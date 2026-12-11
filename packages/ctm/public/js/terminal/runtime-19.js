'use strict';

// Twin of
// lib/seed-push-out.js seedPushOutSequence -- keep identical. This pushed a seeded write's
// rows out of the HEADLESS MIRROR's viewport before the agent's own ESC[?1049h could cover
// them there. The browser client independently restores the same durable-scrollback record
// (a `scrollbackFileSeed:true` snapshot message) with its cursor left on the line after
// the last seed row -- the same rows can just as easily sit in the CLIENT's viewport
// band when the agent then enters the alt screen, uncovered on the mirror but still covered
// on screen. This performs the identical scroll-off-the-top-now maneuver against the
// client's own xterm buffer, at the one moment (still on the normal buffer) it's possible.
// Pure. Returns '' when nothing must be written.
function _seedPushOutSequence(rows, cursorY, activeType) {
  if (activeType !== 'normal') return '';
  const r = Math.floor(Number(rows));
  const y = Math.floor(Number(cursorY));
  if (!(r > 0) || !(y > 0)) return '';
  return '\x1b[' + r + ';1H' + '\n'.repeat(Math.min(y, r)) + '\x1b[H';
}

function _recordTerminalRestoreApplied(s, restoreSig, source, plainSig, identityData, identityOpts) {
  if (!s || !s.term || !restoreSig) return;
  const visibleSig = _terminalBufferRestoreSignature(s);
  if (!visibleSig) return;
  if (!s._terminalRestoreAppliedByDataSig) s._terminalRestoreAppliedByDataSig = Object.create(null);
  if (!s._terminalRestoreAppliedByPlainSig) s._terminalRestoreAppliedByPlainSig = Object.create(null);
  const entry = {
    visibleSig,
    visiblePlainSig: _terminalBufferPlainSignature(s),
    termCols: s.term.cols || 0,
    termRows: s.term.rows || 0,
    mutationSeq: Number(s._terminalMutationSeq || 0),
    source: source || '',
    at: Date.now(),
  };
  s._terminalRestoreAppliedByDataSig[restoreSig] = entry;
  if (plainSig) s._terminalRestoreAppliedByPlainSig[plainSig] = entry;
  s._snapshotRestoreApplyCount = Number(s._snapshotRestoreApplyCount || 0) + 1;
  s._snapshotRestoreLastAppliedSig = restoreSig;
  s._snapshotRestoreLastAppliedSource = source || '';
  s._snapshotRestoreLastAppliedAt = Date.now();
  if (identityData !== undefined) {
    s._lastRestoreIdentity = {
      ..._restorePayloadIdentity(identityData, identityOpts),
      restoreSig,
      plainSig: plainSig || '',
      visibleSig: entry.visibleSig,
      visiblePlainSig: entry.visiblePlainSig,
      termCols: entry.termCols,
      termRows: entry.termRows,
      mutationSeq: entry.mutationSeq,
      source: entry.source,
    };
  }
  _markTerminalContentChanged(s, 'restore-applied:' + (source || 'snapshot'));
  _terminalRenderCheckFullyRendered(s, 'restore-applied:' + (source || 'snapshot'));
}

function _codexRestoreShouldSanitizeTransientBusyRows(s, source) {
  if (!_isClientCodexSession(s) || !s) return false;
  if (!_shouldReconcileCodexTransientStatusRows(s)) return false;
  const label = String(source || '');
  return /\b(?:snapshot|restore|reflow|clean-snapshot)\b/i.test(label) || label === 'snapshot-response';
}

function _sanitizeCodexTransientBusyRowsForRestore(s, data, source) {
  let raw = String(data || '');
  if (!raw || !_codexRestoreShouldSanitizeTransientBusyRows(s, source)) return raw;
  let popupRemoved = 0;
  try {
    const result = window.CodexTransientRestoreSanitizer
      && window.CodexTransientRestoreSanitizer.stripSlashCommandPopupRows(raw);
    if (result && result.removed > 0) {
      raw = String(result.data || '');
      popupRemoved = Number(result.removed) || 0;
    }
  } catch (_) {
    /* expected: `raw` keeps the pre-sanitize value declared above if the sanitizer throws,
       so restore falls back to showing the unsanitized (not-yet-stripped) content instead
       of losing it — worst case a transient busy-row popup is briefly visible, not dropped
       data. */
  }
  const visibleText = _stripAnsiForActivity(raw).replace(/\u00a0/g, ' ');
  if (!_CODEX_BUSY_HINT_RE.test(visibleText)) {
    if (popupRemoved) {
      s._codexTransientStatusRowsSanitizedAt = Date.now();
      s._codexTransientStatusRowsSanitizedSource = source || 'snapshot';
      s._codexTransientStatusRowsSanitizedCount = popupRemoved;
    }
    return raw;
  }
  if (!/(?:^|\n)\s*(?:[›>]\s+\S|user\s*[:>]\s+\S)|\bgpt-[\w.-]+/i.test(visibleText)) return raw;

  const parts = raw.split(/(\r\n|\r|\n)/);
  let removed = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (!line) continue;
    const plain = _stripAnsiForActivity(line).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    if (!plain) continue;
    if (!_isCodexVisibleBusyTerminalLine(plain)) continue;
    parts[i] = '';
    removed += 1;
  }
  if (!removed && !popupRemoved) return raw;
  s._codexTransientStatusRowsSanitizedAt = Date.now();
  s._codexTransientStatusRowsSanitizedSource = source || 'snapshot';
  s._codexTransientStatusRowsSanitizedCount = removed + popupRemoved;
  s._lastCodexBusyTerminalWriteAt = 0;
  s._lastCodexBusyTerminalWriteSeq = 0;
  s._codexTerminalBusyScanCache = null;
  return parts.join('');
}

function _restoreSnapshotData(s, data, onDone, opts) {
  const _applySpanBytes = (data && data.length) || 0;
  const _applySpanSource = 'restore:' + ((opts && (opts.source || opts.kind)) || 'snapshot');
  const _applySpan = (window.CTM_APPLY_SPAN !== false && window.CTMApplySpan)
    ? window.CTMApplySpan.span(_applySpanSource, _applySpanBytes, { sessionId: s && s._id })
    : null;
  const _applySpanOnDone = _applySpan
    ? (result) => { _applySpan.end(_applySpanBytes, s && s._id); if (onDone) onDone(result); }
    : onDone;
  return _restoreSnapshotDataImpl(s, data, _applySpanOnDone, opts);
}

// The destructive snapshot replay begins: drop queued legacy writes, bump the writer generation
// (an older in-flight chunkedWrite abandons), and reset the state-sync frame tuple:
// This replay REPLACES the buffer, so
// it is not a frame base (same rule as the L0 rehydrate, public/index.html:16815-16819); the
// next keyframe re-establishes it. Returns the restore generation (unchanged when there is no writer).
function _beginDestructiveSnapshotReplay(s, restoreGeneration) {
  if (s.writer) {
    s.writer.queue = '';
    s.writer._snapshotGen = (s.writer._snapshotGen || 0) + 1;
    restoreGeneration = s.writer._snapshotGen;
  }
  window.StateSyncClient?.resetFrameApplyState?.(s, 'snapshot-restore');
  return restoreGeneration;
}

function _restoreSnapshotDataImpl(s, data, onDone, opts) {
  if (!s || !s.term || !data) { if (onDone) onDone({ skipped: true, empty: true }); return; }
  s._codexTerminalBusyScanCache = null;
  // The snapshot viewport offset indexes the payload as sent; transforms can change its
  // length, so the viewport-only refresh must slice the raw payload first.
  const rawRestoreData = String(data);
  // Memoize the whole snapshot and, if needed, its viewport slice within this restore.
  const _restoreTransformMemo = new Map();
  opts = opts || {};
  data = _restoreTransformChainCached(s, data, opts.source || opts.kind || 'snapshot', _restoreTransformMemo);
  const restoreOpts = {
    ...opts,
    kind: opts.kind || 'snapshot',
    cols: opts.cols || s.term.cols,
    rows: opts.rows || s.term.rows,
  };
  const activationSessionId = _resumeClientSessionId(s);
  const reportPaint = () => {
    if (!activationSessionId) return;
    _scheduleActivationPaintReport(activationSessionId);
  };
  const incomingSeq = Math.max(0, Number(restoreOpts.seq || 0));
  // Do not skip a snapshot that is the first one to provide scrollback. A viewport fingerprint
  // alone cannot prove the client owns its earlier rows.
  const _restoreBuf = s.term.buffer && s.term.buffer.active;
  const snapshotExpandsScrollback = !!_restoreBuf && _restoreBuf.type !== 'alternate'
    && _restoreBuf.baseY === 0 && rawRestoreData.split(/\r\n|\n/).length > s.term.rows;
  // The L0 rehydrate path no longer seeds a claimed seq (it resets the tuple instead)
  // -- read the ONE committed baseline here too, if a real frame has committed one since.
  if (!snapshotExpandsScrollback && s._l0CacheApplied && incomingSeq > 0 && incomingSeq === Number(s._stateSyncBaseline?.seq || 0)) {
    _terminalRenderCheckFullyRendered(s, 'snapshot-l0-seq-match-skip');
    reportPaint();
    if (onDone) onDone({ skipped: true, l0SeqMatch: true });
    return;
  }
  // Cheap identity check runs BEFORE the full restoreSig (FNV over the whole payload) /
  // plainSig (7 regex passes + split/map) chain below. It can ONLY take a skip decision
  // that _maybeSkipDuplicateTerminalRestore would also have taken, by mirroring every one
  // of that function's own guards (force-requested, placeholder-active, meaningful-
  // content, source-fidelity, mutationSeq-unchanged, visible-buffer match) against the
  // identity recorded by the last apply/confirm in THIS function (_recordTerminalRestore
  // Applied only stamps s._lastRestoreIdentity from _restoreSnapshotDataImpl's own two
  // call sites -- see there). Any missing precondition falls through to the existing
  // full-signature computation untouched below; a wrong skip here would paint a stale
  // terminal, so this never guesses.
  let restoreSignatures = null;
  if (!snapshotExpandsScrollback && _restoreIdentityFastpathEnabled()
      && !_terminalRestoreForceRequested(s, restoreOpts)
      && !s._restorePlaceholderActive
      && _terminalBufferHasMeaningfulContent(s)) {
    const prior = s._lastRestoreIdentity;
    const nextSource = restoreOpts.source || restoreOpts.kind || 'snapshot';
    if (prior
        && _terminalRestoreFidelity(prior.source) === _terminalRestoreFidelity(nextSource)
        && _switchIdentityFastpathFreshnessOk(s, prior)) {
      const identity = _restorePayloadIdentity(data, restoreOpts);
      if (_restorePayloadIdentityMatches(identity, prior)) {
        const visibleSig = _terminalBufferRestoreSignature(s);
        const visiblePlainSig = _terminalBufferPlainSignature(s);
        const visibleExactMatch = !!(visibleSig && visibleSig === prior.visibleSig);
        const visiblePlainMatch = !!(prior.plainSig && visiblePlainSig && visiblePlainSig === prior.plainSig);
        const colsRowsOk = visiblePlainMatch || (prior.termCols === s.term.cols && prior.termRows === s.term.rows);
        if ((visibleExactMatch || visiblePlainMatch) && colsRowsOk) {
          s._snapshotRestoreSkipCount = Number(s._snapshotRestoreSkipCount || 0) + 1;
          s._snapshotRestoreLastSkippedAt = Date.now();
          s._snapshotRestoreLastSkippedSource = nextSource;
          _terminalRenderCheckFullyRendered(s, 'snapshot-duplicate-skip');
          reportPaint();
          if (onDone) onDone({ skipped: true, signature: prior.restoreSig, visibleSig, identityFastPath: true });
          return;
        }
      }
    }
  }
  if (!restoreSignatures) {
    restoreSignatures = (window.CTM_APPLY_SPAN !== false && window.CTMApplySpan)
      ? window.CTMApplySpan.measure('restore-signatures', (data && data.length) || 0, () => ({
        restoreSig: _terminalRestoreDataSignature(data, restoreOpts),
        plainSig: _terminalRestorePlainSignature(data),
      }), { sessionId: s && s._id })
      : {
        restoreSig: _terminalRestoreDataSignature(data, restoreOpts),
        plainSig: _terminalRestorePlainSignature(data),
      };
  }
  const skip = snapshotExpandsScrollback
    ? null
    : _maybeSkipDuplicateTerminalRestore(s, data, restoreOpts, restoreSignatures);
  if (skip) {
    _terminalRenderCheckFullyRendered(s, 'snapshot-duplicate-skip');
    reportPaint();
    if (onDone) onDone(skip);
    return;
  }
  // Non-destructive: if the client buffer already matches the snapshot's content
  // fingerprint, the RIS-reset + full rewrite would only cause flicker. Skip it.
  // (Distinct from _maybeSkipDuplicateTerminalRestore, which compares the incoming
  // snapshot DATA signature; this compares our ACTUAL current buffer to server truth.)
  // _localSeq is advanced by the snapshot caller's done-callback (onSnapshot reads
  // msg.snapshotCurrentMarker AFTER onDone), so we don't set it here.
  try {
    if (!snapshotExpandsScrollback && opts.fp && window.TerminalReconciler
        && window.TerminalReconciler.clientFingerprint(s.term) === opts.fp) {
      _recordTerminalRestoreApplied(s, restoreSignatures.restoreSig,
        restoreOpts.source || restoreOpts.kind || 'snapshot', restoreSignatures.plainSig,
        data, restoreOpts);
      _terminalRenderCheckFullyRendered(s, 'snapshot-fp-match-skip');
      reportPaint();
      if (onDone) onDone({ skipped: true, fpMatch: true });
      return;
    }
  } catch {}
  s._restorePlaceholderActive = false;
  const restoreSig = restoreSignatures.restoreSig;
  const plainSig = restoreSignatures.plainSig;
  const restoreWriter = s.writer;
  let restoreGeneration = restoreWriter ? (restoreWriter._snapshotGen || 0) : 0;
  const ownsRestoreGeneration = () => s.writer === restoreWriter
    && (!restoreWriter || (restoreWriter._snapshotGen || 0) === restoreGeneration);
  const finishDone = () => {
    if (!ownsRestoreGeneration()) return;
    _recordTerminalRestoreApplied(s, restoreSig, restoreOpts.source || restoreOpts.kind || 'snapshot', plainSig,
      data, restoreOpts);
    // This is ordinary snapshot metadata: a compact viewport refresh may safely leave the
    // existing scrollback alone only if the snapshot's scrollback identity and grid match.
    s._snapshotScrollbackFp = opts.snapshotScrollbackFp || '';
    s._snapshotRestoreGridCols = Number(restoreOpts.cols || 0);
    s._snapshotRestoreAppliedAt = Date.now();
    if (_reconcileDampingEnabled()) {
      s._reconcileDampingState = {
        ...(s._reconcileDampingState || {}),
        postRestoreBeats: 1,
        divergentIdleBeats: 0,
      };
    }
    _restoreCapturedTerminalViewport(s);
    _forceTerminalPaint(s);
    if (s._promptAnchors?.invalid || s._promptAnchorLivePending) {
      _schedulePromptAnchorRebuild(
        s._id || activationSessionId || '',
        'snapshot-restore-complete',
      );
    }
    reportPaint();
    if (onDone) onDone({ skipped: false, signature: restoreSig });
  };
  // The durable-scrollback
  // seed (opts.durableSeed === true, set by onSnapshot from
  // msg.scrollbackFileSeed -- the record the mirror was seeded with, composed or raw) can
  // leave the seed's own rows -- incl. the seam marker -- in the CLIENT's viewport band,
  // exactly like the mirror-side gap closed earlier. Run the same push-out against the client
  // buffer here, BEFORE finishDone() records the restore, so the signature/paint bookkeeping
  // below sees the buffer in its final (pushed-out) state. Every other snapshot, and an
  // alt-active buffer, is byte-for-byte unchanged.
  const done = (status) => {
    if (!ownsRestoreGeneration()) return;
    if (status && status !== 'complete') {
      reportPaint();
      if (onDone) onDone({ skipped: true, writeStatus: status });
      return;
    }
    let pushOutSeq = '';
    try {
      if (restoreOpts.durableSeed === true) {
        const activeBuf = s.term.buffer.active;
        const normalBuf = s.term.buffer.normal;
        pushOutSeq = _seedPushOutSequence(
          s.term.rows,
          normalBuf && normalBuf.cursorY,
          activeBuf && activeBuf.type,
        );
      }
    } catch { /* expected: a torn/disposed term must not block finishDone below */ }
    if (!pushOutSeq) {
      finishDone();
      return;
    }
    // Through the chunked writer (the ledgered write machinery, bin/terminal-write-lint.js):
    // a few dozen bytes, one slice, same queue as the replay it follows.
    chunkedWrite(s, pushOutSeq, finishDone, {
      source: 'restore-seed-push-out',
      onSettled: (reason) => { if (reason && reason !== 'complete') done(reason); },
    });
  };
  // A snapshot may provide an unchanged scrollback identity plus a new viewport slice. Apply
  // that slice in place only when the current grid and scrollback identity prove it safe.
  const rowsOnlyCols = Math.floor(Number(restoreOpts.cols) || 0);
  const rowsOnlyRows = Math.floor(Number(restoreOpts.rows) || 0);
  const rowsOnlyEligible = !!opts.snapshotScrollbackFp
    && Number(opts.snapshotViewportOffset) > 0
    && rowsOnlyCols > 0
    && rowsOnlyCols === Math.floor(Number(s._snapshotRestoreGridCols) || 0)
    && opts.snapshotScrollbackFp === s._snapshotScrollbackFp;
  // The rows-only fast path replays a grid-relative viewport slice, so it may
  // only run on a grid this client actually adopted. A narrow refused at the cols-pin chokepoint
  // lands as a hybrid (local cols, snapshot rows), and the slice would then be replayed onto a
  // grid nobody holds -- skip the fast path and fall through to the full restore below.
  const rowsOnlyAdopted = rowsOnlyEligible
    ? _adoptTerminalGrid(s, rowsOnlyCols, rowsOnlyRows, 'rows-only-restore-resize')
    : false;
  if (rowsOnlyEligible && rowsOnlyAdopted) {
    try {
      // Slice raw data at the server-stamped boundary, then use the same transform chain as
      // the full restore. The existing scrollback remains untouched.
      const rowsOnlySource = restoreOpts.source || restoreOpts.kind || 'snapshot';
      const viewportSlice = _restoreTransformChainCached(
        s,
        rawRestoreData.slice(Number(opts.snapshotViewportOffset) || 0),
        rowsOnlySource,
        _restoreTransformMemo);
      // Home + erase-screen (not RIS) clears the viewport only; matching scrollback remains.
      const rowsOnlyReplay = TERMINAL_SYNC_FRAME_START + '\x1b[H\x1b[2J' + viewportSlice + TERMINAL_SYNC_FRAME_END;
      _flowNoteReceived(s, rowsOnlyReplay.length, rowsOnlySource);
      const rowsOnlyDone = (status) => {
        done(status);
      };
      if (rowsOnlyReplay.length > _terminalChunkSizeForWrite(s, rowsOnlyReplay, restoreOpts.source || restoreOpts.kind || 'snapshot')) {
        chunkedWrite(s, rowsOnlyReplay, rowsOnlyDone, {
          source: restoreOpts.source || restoreOpts.kind || 'snapshot',
          onSettled: (reason) => { if (reason && reason !== 'complete') done(reason); },
        });
      } else {
        _terminalWriteTracked(s, rowsOnlyReplay, restoreOpts.source || restoreOpts.kind || 'snapshot', rowsOnlyDone);
      }
      return;
    } catch { /* fall through to the destructive path below */ }
  }
  if (restoreOpts.fontMetricsChanged === true) {
    _runTerminalMutation(s, 'snapshot-font-metrics-clear-atlas', () => s.term.clearTextureAtlas());
  }
  const localSwitchEpisode = s._switchPaintEpisode && !s._switchPaintEpisode.settled;
  if (localSwitchEpisode) {
    window.StateSyncClient?.noteDestructiveWrite?.(
      s._switchPaintEpisode,
      restoreOpts.source || restoreOpts.kind || 'snapshot-replay',
      Date.now(),
    );
  } else if (window.StateSyncClient?.noteDestructiveRestore
      && !(s._viewerRole === 'secondary' && String(restoreOpts.source || restoreOpts.kind || '') === 'secondary-push')) {
    // The sibling
    // design budgets secondary-push restores to <=1 Hz on a real secondary viewer — three
    // of them landing in a 30s window is the expected cadence, not a storm, so this branch
    // must not feed the "Stabilizing view..." chip's destructive-restore counter for them.
    const priorStorm = s._resumeRenderStorm || { events: [] };
    s._resumeRenderStorm = window.StateSyncClient.noteDestructiveRestore(
      priorStorm,
      Date.now(),
      restoreOpts.source || restoreOpts.kind || 'snapshot',
    );
    if (s._resumeRenderStorm.stabilizing && !priorStorm.stabilizing) {
      send({
        type: 'client-diag',
        id: activationSessionId || s._id || '',
        event: 'resume-render-storm',
        destructiveApplies: s._resumeRenderStorm.count,
        sources: s._resumeRenderStorm.events.slice(-3).map((event) => String(event.source || 'snapshot')),
      });
      _renderResumeChip(s);
    }
  }
  restoreGeneration = _beginDestructiveSnapshotReplay(s, restoreGeneration);
  // Queue RIS with the snapshot bytes instead of calling term.reset()
  // synchronously. xterm processes term.write() calls FIFO; a direct reset
  // can run before older queued writes have parsed, letting those stale bytes
  // land after the reset and before the authoritative replay.
  const replay = TERMINAL_SYNC_FRAME_START
    + TERMINAL_FULL_RESET_WITH_SCROLLBACK
    + data
    + TERMINAL_SYNC_FRAME_END;
  _flowNoteReceived(s, replay.length, restoreOpts.source || restoreOpts.kind || 'snapshot');
  if (replay.length > _terminalChunkSizeForWrite(s, replay, restoreOpts.source || restoreOpts.kind || 'snapshot')) {
    const replaySource = restoreOpts.source || restoreOpts.kind || 'snapshot';
    const promptAnchorRestoreToken = _beginPromptAnchorRestore(
      s,
      'snapshot-restore-start:' + replaySource,
    );
    chunkedWrite(s, replay, done, {
      source: replaySource,
      onSettled: (reason) => {
        _settlePromptAnchorRestore(
          s._id || activationSessionId || '',
          s,
          promptAnchorRestoreToken,
          'snapshot-restore-' + (reason || 'complete'),
        );
        if (reason && reason !== 'complete') done(reason);
      },
    });
  } else {
    const replaySource = restoreOpts.source || restoreOpts.kind || 'snapshot';
    const promptAnchorRestoreToken = _beginPromptAnchorRestore(
      s,
      'snapshot-restore-start:' + replaySource,
    );
    _terminalWriteTracked(s, replay, replaySource, (status) => {
      _settlePromptAnchorRestore(
        s._id || activationSessionId || '',
        s,
        promptAnchorRestoreToken,
        'snapshot-restore-' + (status || 'complete'),
      );
      done(status);
    });
  }
}

function _captureTerminalViewportIntent(s) {
  const writer = s && s.writer;
  const buf = s && s.term && s.term.buffer && s.term.buffer.active;
  if (!writer || !buf) return null;
  const preserve = !!writer._userScrollLocked;
  return {
    preserve,
    viewportY: Math.max(0, Number(buf.viewportY || 0)),
    anchor: preserve ? _getScrollAnchor(s.term) : null,
    followMode: !!writer.followMode,
    userScrollLocked: !!writer._userScrollLocked,
  };
}

function _restoreTerminalViewportIntent(s, intent) {
  if (!s || !s.term || !s.writer || !intent || !intent.preserve) return false;
  const restoreSavedViewport = () => {
    const buf = s.term && s.term.buffer && s.term.buffer.active;
    if (!buf) return;
    _withProgrammaticTerminalScroll(s, () => {
      if (intent.anchor) {
        _restoreScrollAnchor(s.term, intent.anchor);
      } else {
        const target = Math.max(0, Math.min(Number(intent.viewportY || 0), Number(buf.baseY || 0)));
        s.term.scrollToLine(target);
      }
    }, 'restore-viewport-intent');
  };
  s.writer.followMode = false;
  s.writer._userScrollLocked = true;
  restoreSavedViewport();
  requestOwnerFrame(s, '_viewportIntentRestoreRaf', function restoreViewportIntent() {
    if (!s || !s.term || !s.writer) return;
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    restoreSavedViewport();
    _requestHelperTextareaAlign(s);
  });
  return true;
}

// _authoritativeRecoveryTimer/_authoritativeRecoveryRetryTimer were
// exclusively owned by the deleted _scheduleAuthoritativeSnapshotRecovery setTimeout loop --
// clearing them here is dead code now that nothing ever sets them. _authoritativeRecoveryInFlight/
// _authoritativeRecoveryReason are still written by the live authoritative-recovery path
// (_requestStateSyncAuthoritativeRecovery, runtime-06.js) on every real request, so this
// teardown reset stays.
function _clearAuthoritativeSnapshotRecovery(s) {
  if (!s) return;
  s._authoritativeRecoveryInFlight = false;
  s._authoritativeRecoveryReason = '';
}

function _needsAuthoritativeSnapshotRecovery(s) {
  return !!(s && (
    s._needsAuthoritativeSnapshot ||
    s._needsLifecycleSnapshot ||
    s._serverDroppedOutput ||
    (s.writer && s.writer._queueTruncated)
  ));
}

// The setTimeout retry loop
// (300ms initial delay, re-armed at 1200ms on a draft/grid-decision
// defer or a failed send, and again on a 4.5s-doubling-to-60s post-send retry) is deleted.
// Every caller now either routes through an already-pinned direct requester (see
// onTerminalDirty below) or, holding no client-known fact, records one divergence row per
// episode (see _maybeRecoverCodexIdleTerminalRender / _maybeRecoverClaudeIdleTerminalRender
// in runtime-10.js, and onSnapshot's compose-pending / reflow-stale-skip /
// snapshot-skipped-active-input branches in index.html).

// Moved here -- runtime-16.js is tight against its file-size
// baseline, this file has headroom under the generic 1500-line ceiling: the nine heal
// sites record ONE 'terminal-render-divergence' client-diag row per (session, site) episode
// instead of requesting a repaint, reusing the existing client-diag channel. `site` matches
// the site ids; `trigger` is a fixed enum value; extraDetails folds in probe flags
// beyond _lastTerminalReconcileProbe. Episode rule: at most one row per (session, site)
// until _clearTerminalRenderDivergenceEpisodes(s) fires on convergence (_maybeReconcile's
// 'ok' verdict, index.html).
function _reportTerminalRenderDivergence(s, id, site, trigger, extraDetails) {
  if (!s || !id || !site) return false;
  const open = s._terminalRenderDivergenceEpisodes || (s._terminalRenderDivergenceEpisodes = Object.create(null));
  if (open[site]) return false; // episode already reported; wait for convergence
  open[site] = true;
  const probe = s._lastTerminalReconcileProbe || {};
  send({
    type: 'client-diag', id, event: 'terminal-render-divergence',
    details: Object.assign({
      site,
      trigger: trigger || '',
      reason: probe.reason || '',
      verdict: probe.verdict || '',
      action: probe.action || '',
      provider: probe.provider || '',
      cols: Number(probe.cols) || 0,
      rows: Number(probe.rows) || 0,
      serverCols: Number(probe.serverCols) || 0,
      serverRows: Number(probe.serverRows) || 0,
    }, extraDetails || {}),
  });
  return true;
}

function _clearTerminalRenderDivergenceEpisodes(s) {
  if (s) s._terminalRenderDivergenceEpisodes = null;
}

function _rebaseStateSyncDirtyGenerationForSocket(s, socketGeneration) {
  if (!s) return false;
  const generation = Math.max(0, Number(socketGeneration || 0));
  if (!(generation > 0) || generation !== Number(state._socketGeneration || 0)) return false;
  if (Number(s._stateSyncAuthoritativeRecoveryDirtySocketGeneration || 0) !== generation) {
    s._stateSyncAuthoritativeRecoveryDirtyGeneration = 0;
    s._stateSyncAuthoritativeRecoveryDirtySocketGeneration = generation;
    if (s._stateSyncAuthoritativeRecovery) s._stateSyncAuthoritativeRecovery.dirtyGeneration = 0;
    if (s._secondarySnapshotRecovery
        && Number(s._secondarySnapshotRecovery.socketGeneration || 0) !== generation) {
      _clearSecondarySnapshotRecovery(s);
    }
  }
  return true;
}

function onTerminalDirty(msg) {
  const s = state.sessions.get(msg.id);
  if (!s) return;
  const socketGeneration = Math.max(0, Number(msg.socketGeneration || 0));
  if (!(socketGeneration > 0)
      || socketGeneration !== Number(state._socketGeneration || 0)) return;
  if (!_rebaseStateSyncDirtyGenerationForSocket(s, socketGeneration)) return;
  s._serverDroppedOutput = true;
  s._stateSyncAuthoritativeRecoveryDirtyGeneration = Math.max(
    Number(s._stateSyncAuthoritativeRecoveryDirtyGeneration || 0),
    Number(msg.dirtyGeneration || 0),
  );
  s._needsAuthoritativeSnapshot = true;
  s._hotRealtimeEligible = false;
  if (s.writer) s.writer._queueTruncated = true;
  _terminalRenderMarkDirty(s, 'terminal-dirty:' + (msg.reason || 'server'));
  _terminalRenderCheckFullyRendered(s, 'terminal-dirty');
  if (s._viewerRole === 'secondary') {
    _armSecondarySnapshotRecovery(s, msg.id, { ...msg, socketGeneration });
    return;
  }
  _markStateSyncAuthoritativeRecoveryDebt(s, msg.reason || 'server');
  const visible = state.activeTab === msg.id || isSessionVisibleInSplit(msg.id);
  // The server telling us it dropped output is a client-known STATE
  // fact, so this still makes ONE direct request -- but always through the SAME
  // already-pinned _requestStateSyncAuthoritativeRecovery call (recoveryCallers still pins
  // onTerminalDirty at count 1), just varying deferUntilVisible instead of branching to a
  // second call site. The deleted _scheduleAuthoritativeSnapshotRecovery setTimeout retry
  // loop is gone; when the state-sync route isn't established yet (bootstrap-pending / stale
  // socket generation) there is no already-pinned path to route through, so this records one
  // divergence row per episode instead of retrying on a timer.
  if (_stateSyncRouteOwnsRecovery(s)) {
    _requestStateSyncAuthoritativeRecovery(s, msg.id, msg.reason || 'server', {
      cols: Number(s.term?.cols || 0),
      rows: Number(s.term?.rows || 0),
      deferUntilVisible: !visible,
    });
    return;
  }
  _reportTerminalRenderDivergence(s, msg.id, 'terminal-dirty', 'snapshot-retry');
}

function _latestTerminalInputAt(s) {
  if (!s) return 0;
  return Math.max(Number(s._lastInputAt) || 0, Number(s.writer && s.writer._lastInputAt) || 0);
}

function _activeTerminalHasFocus(s) {
  const active = document.activeElement;
  return !!(s && s.container && active && s.container.contains(active) && isTerminalFocusElement(active));
}

function _secondarySnapshotMatchesRecovery(s, msg, restoreSource) {
  const pending = s?._secondarySnapshotRecovery;
  const source = restoreSource == null ? _snapshotRestoreSource(s, msg) : restoreSource;
  return !!(s && pending && s._viewerRole === 'secondary'
    && String(source || '') === 'secondary-push'
    && Number(msg?.socketGeneration || 0) === Number(state._socketGeneration || 0)
    && Number(msg?.socketGeneration || 0) === Number(pending.socketGeneration || 0)
    && Number(msg?.dirtyGeneration || 0) >= Number(pending.dirtyGeneration || 0));
}

function _snapshotWouldClobberActiveTerminal(s, msg) {
  if (!s || !s.term) return false;
  const restoreSource = _snapshotRestoreSource(s, msg);
  if (_snapshotSourceIsFinalExit(restoreSource)) return false;
  const serverRepairSnapshot = restoreSource === 'clean-snapshot';
  const id = msg && typeof msg === 'object' ? msg.id : msg;
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return false;
  if (!_terminalBufferHasMeaningfulContent(s)) return false;

  const requestAt = Number(s._snapshotRequestedAt || s._snapshotPending || 0);
  const lastInputAt = _latestTerminalInputAt(s);
  const lastWriteAt = Number(s._lastTerminalWriteAt) || 0;
  const requestFresh = !!(requestAt && Date.now() - requestAt < 30000);
  const changedAfterRequest = !!(requestFresh && Math.max(lastInputAt, lastWriteAt) > requestAt);
  const activeDraft = _activeTerminalHasFocus(s) &&
    (_terminalInputDraftHasContent(s) || _terminalRecentUserInputActive(s));
  const activeSynchronizedWrite = _terminalWriteOrSyncActive(s);
  const correlatedSecondaryRecovery = _secondarySnapshotMatchesRecovery(s, msg, restoreSource);
  // A terminal-dirty recovery is already known to have dropped live output.
  // Its forced reflow is the authoritative replacement, so waiting for the
  // synchronized writer to become idle can reject the one frame that clears the
  // recovery state forever. A focused draft, including the short post-newline
  // interval where the draft tracker is empty, remains non-negotiable.
  const forcedAuthoritativeRecovery = _snapshotSourceIsForcedReflow(restoreSource, msg)
    && _needsAuthoritativeSnapshotRecovery(s);
  if (activeDraft) return true;
  if (forcedAuthoritativeRecovery) return false;
  // A secondary-push is independently correlated to server dirty/socket
  // generations; it is not the response to the legacy snapshot request clock.
  // Preserve draft and in-progress write protection, then let the repair land.
  if (correlatedSecondaryRecovery) return activeSynchronizedWrite;
  const snapshotText = msg && typeof msg === 'object' && msg.data
    ? _stripAnsiForActivity(msg.data)
    : '';
  let newerCodexBusyRedraw = false;
  if (requestFresh && _clientAgentTypeForSession(s) === 'codex') {
    const requestSeq = Number(s._snapshotRequestSeq || 0);
    const liveBusySeq = Number(s._lastCodexBusyTerminalWriteSeq || 0);
    const liveBusyAt = Number(s._lastCodexBusyTerminalWriteAt || 0);
    const busyAfterRequest = requestSeq ? liveBusySeq > requestSeq : liveBusyAt >= requestAt;
    newerCodexBusyRedraw = busyAfterRequest && !_CODEX_BUSY_HINT_RE.test(snapshotText);
  }

  return activeSynchronizedWrite || (!serverRepairSnapshot && (changedAfterRequest || newerCodexBusyRedraw));
}

function _snapshotRestoreRequestRecord(s, msg) {
  if (!s || !msg) return null;
  const restoreSeq = Number(msg.clientRestoreSeq || 0);
  if (restoreSeq > 0 && s._terminalRestoreRequestsBySeq && s._terminalRestoreRequestsBySeq[restoreSeq]) {
    return s._terminalRestoreRequestsBySeq[restoreSeq];
  }
  const requestedAt = Number(s._snapshotRequestedAt || 0);
  if (Number.isFinite(requestedAt) && requestedAt > 0 && Date.now() - requestedAt < 30000) {
    return {
      source: s._snapshotRequestSource || '',
      at: requestedAt,
      stateSyncSeq: Number(s._snapshotRequestStateSyncSeq || 0),
    };
  }
  return null;
}

function _snapshotSourceIsForcedReflow(source, msg) {
  const label = String(source || '');
  return label === 'reflow'
    || !!(msg && (
      msg.restoreSource === 'reflow'
      || msg.restoreReason === 'reflow'
    ));
}

function _snapshotIsAuthoritativeForStateSync(s, msg, restoreSource) {
  if (_snapshotSourceIsFinalExit(restoreSource)) return true;
  if (restoreSource === 'clean-snapshot') return true;
  if (_snapshotSourceIsReconcile(restoreSource, msg)) return true;
  if (_snapshotSourceIsForcedReflow(restoreSource, msg)) return true;
  return !!(s && (s._needsAuthoritativeSnapshot || s._serverDroppedOutput || s._needsLifecycleSnapshot));
}

function _snapshotSatisfiesStateSyncKeyframeRequest(s, msg, restoreSource) {
  return (String(restoreSource || '') === 'secondary-push' && s?._viewerRole === 'secondary')
    || _snapshotIsAuthoritativeForStateSync(s, msg, restoreSource);
}

function _stateSyncFrameAppliedAfterSnapshotRequest(s, msg, restoreSource) {
  if (!s || !msg || window.CTM_STATE_SYNC !== true) return false;
  if (_snapshotIsAuthoritativeForStateSync(s, msg, restoreSource)) return false;
  if (!_terminalBufferHasMeaningfulContent(s, 40)) return false;
  const request = _snapshotRestoreRequestRecord(s, msg);
  if (!request) return false;
  const currentSeq = Math.max(Number(s._stateSyncBaseline?.seq || 0), Number(s._stateSyncLastRenderedSeq || 0));
  if (currentSeq <= 0) return false;
  return currentSeq > Number(request.stateSyncSeq || 0);
}

function _snapshotClientRestoreSeq(msg) {
  const seq = Number(msg && msg.clientRestoreSeq);
  return Number.isFinite(seq) && seq > 0 ? seq : 0;
}

function _snapshotAuthoritativeMarker(msg) {
  if (!msg) return null;
  if (msg.snapshotCurrentMarker != null) return msg.snapshotCurrentMarker;
  if (msg.snapshotMarker != null) return msg.snapshotMarker;
  return null;
}

function _snapshotPositiveDimension(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function _snapshotRestoreSource(s, msg) {
  const explicit = String((msg && (msg.restoreSource || msg.source)) || '');
  if (explicit) return explicit;
  const seq = _snapshotClientRestoreSeq(msg);
  const request = seq && s && s._terminalRestoreRequestsBySeq
    ? s._terminalRestoreRequestsBySeq[seq]
    : null;
  return (request && request.source) || (s && s._snapshotRequestSource) || 'snapshot-response';
}

function _snapshotSourceIsFinalExit(source) {
  const label = String(source || '');
  return label === 'codex-final-exit'
    || label === 'claude-final-exit'
    || label === 'approval-transition-before-exit'
    || label.endsWith('-exited-final-cache');
}

function _snapshotSourceIsReconcile(source, msg) {
  if (String(source || '') === 'reconcile') return true;
  return !!(msg && (msg.restoreReason === 'reconcile' || msg.restoreSource === 'reconcile'));
}

function _snapshotShouldSkipEquivalentCleanRestore(s, msg, restoreSource) {
  if (!s || !s.term || !msg || msg.interim || !msg.data) return false;
  if (String(restoreSource || '') !== 'clean-snapshot') return false;
  if (s._restorePlaceholderActive) return false;
  if (s._serverDroppedOutput || s._needsAuthoritativeSnapshot || s._needsLifecycleSnapshot) return false;
  const writer = s.writer || null;
  if (writer && (writer.queue || writer.scheduled || writer._chunking || writer._queueTruncated)) return false;
  if (!_terminalBufferHasMeaningfulContent(s, 80)) return false;
  const snapshotSig = _terminalRestorePlainSignature(msg.data);
  const localSig = _terminalBufferPlainSignature(s);
  if (!snapshotSig || !localSig || snapshotSig !== localSig) return false;
  s._snapshotRestoreSkipCount = Number(s._snapshotRestoreSkipCount || 0) + 1;
  s._snapshotRestoreLastSkippedAt = Date.now();
  s._snapshotRestoreLastSkippedSource = 'clean-snapshot-equivalent';
  s._snapshotRestoreLastSkippedSig = snapshotSig;
  return true;
}

function _snapshotShouldSkipSupersededRestore(s, msg) {
  if (!s || !msg) return false;
  const seq = _snapshotClientRestoreSeq(msg);
  const latestRequestSeq = Number(s._terminalRestoreRequestSeq || 0);
  if (seq && latestRequestSeq && seq < latestRequestSeq) return true;

  const lastAppliedSeq = Number(s._terminalRestoreAppliedSeq || 0);
  if (seq && lastAppliedSeq && seq < lastAppliedSeq) return true;

  const recentReflowAt = Number(s._lastReflowSnapshotAppliedAt || 0);
  if (msg.interim && recentReflowAt && Date.now() - recentReflowAt < 12000 && _terminalBufferHasMeaningfulContent(s, 80)) {
    return true;
  }

  return false;
}

function _recordSnapshotRestoreApplied(s, msg, source) {
  if (!s || !msg || msg.interim) return;
  const seq = _snapshotClientRestoreSeq(msg);
  if (seq) s._terminalRestoreAppliedSeq = Math.max(Number(s._terminalRestoreAppliedSeq || 0), seq);
  const restoreSource = source || _snapshotRestoreSource(s, msg);
  // A non-interim snapshot/reflow is authoritative for the client grid it paints.
  // Keep the reconciler's server-side fingerprint/seq aligned with that accepted
  // frame; otherwise the 3s self-check can compare the just-fixed terminal against
  // a stale heartbeat and request a reconcile that reverts the render a few seconds
  // after a successful reflow.
  if (msg.fp) {
    s._serverFp = String(msg.fp);
    const cols = _snapshotPositiveDimension(msg.ptyCols) || _snapshotPositiveDimension(msg.cols) || _snapshotPositiveDimension(s.term && s.term.cols);
    const rows = _snapshotPositiveDimension(msg.ptyRows) || _snapshotPositiveDimension(msg.rows) || _snapshotPositiveDimension(s.term && s.term.rows);
    if (cols) s._serverFpCols = cols;
    if (rows) s._serverFpRows = rows;
    const marker = _snapshotAuthoritativeMarker(msg);
    if (marker != null) s._serverSeq = marker;
    s._snapshotAdoptedFpAt = Date.now();
    s._snapshotAdoptedFpSource = restoreSource;
  }
  if (restoreSource === 'reflow') {
    s._lastReflowSnapshotAppliedAt = Date.now();
    s._lastReflowSnapshotSeq = seq || Number(s._terminalRestoreRequestSeq || 0);
  }
  if (_snapshotSourceIsFinalExit(restoreSource)) {
    s._terminalFinalSnapshotProtectedAt = Date.now();
    s._terminalFinalSnapshotProtectedSource = restoreSource;
  }
}

function _notifyStateSyncRestoreApplied(s, msg, source) {
  if (window.CTM_STATE_SYNC !== true || !msg || msg.interim || !msg.id) return;
  try {
    send({
      type: 'restore-applied',
      id: msg.id,
      clientRestoreSeq: _snapshotClientRestoreSeq(msg),
      restoreSource: source || _snapshotRestoreSource(s, msg),
    });
  } catch {}
}

function _snapshotRestoreReason(msg) {
  return String((msg && (msg.restoreReason || msg.reason || msg.snapshotReason)) || '');
}

function _snapshotIsRoutineCleanFrame(restoreSource, msg) {
  const source = String(restoreSource || '');
  const reason = _snapshotRestoreReason(msg);
  const routineReason = /^(?:output-quiet|turn-settle|status-bus:)/i.test(reason);
  if (source === 'clean-snapshot') return routineReason;
  return routineReason && /(?:snapshot|attach|reflow|restore)-cache$/i.test(source);
}

function _snapshotMarkerChanged(msg) {
  const marker = String((msg && msg.snapshotMarker) || '');
  const current = String((msg && msg.snapshotCurrentMarker) || '');
  return !!(marker && current && marker !== current);
}

function _rememberSkippedSnapshot(s, source, reason) {
  if (!s) return;
  s._snapshotRestoreSkipCount = Number(s._snapshotRestoreSkipCount || 0) + 1;
  s._snapshotRestoreLastSkippedAt = Date.now();
  s._snapshotRestoreLastSkippedSource = source || 'snapshot';
  s._snapshotRestoreLastSkippedReason = reason || '';
  const controller = s.terminalRenderController;
  if (controller && typeof controller._remember === 'function') {
    controller._remember('snapshot-skip:' + (source || 'snapshot'), { reason: reason || '' });
  }
}

function _snapshotShouldRejectRoutineCleanRegression(s, msg, restoreSource) {
  if (!s || !s.term || !msg || msg.interim || !msg.data) return false;
  if (!_isClientCodexSession(s)) return false;
  if (!_snapshotIsRoutineCleanFrame(restoreSource, msg)) return false;
  if (s._restorePlaceholderActive) return false;
  if (s._serverDroppedOutput || s._needsAuthoritativeSnapshot || s._needsLifecycleSnapshot) return false;
  const writer = s.writer || null;
  if (writer && (writer._queueTruncated || writer._chunking || writer._syncFrameChunkingDepth)) return false;
  if (!_terminalBufferHasMeaningfulContent(s, 80)) return false;
  if (_snapshotMarkerChanged(msg)) return 'stale-marker';
  const protectedAt = Number(s._terminalFinalSnapshotProtectedAt || 0);
  if (protectedAt && Date.now() - protectedAt < 5 * 60 * 1000) {
    const local = _terminalBufferPlainStats(s);
    const snapshot = _terminalAnsiTextStats(msg.data);
    const snapshotText = _stripAnsiForActivity(msg.data || '');
    const localHasMoreContent = !!(local && snapshot && local.nonBlank >= 6 && (
      snapshot.nonBlank < Math.floor(local.nonBlank * 0.7) ||
      snapshot.printableChars < Math.floor(local.printableChars * 0.75)
    ));
    const losesExitBanner = !!(local && local.hasExitBanner && !/\[Process exited with code \d+\]/.test(snapshotText));
    if (localHasMoreContent || losesExitBanner) return 'post-final-short-regression';
  }
  const snapshotBusy = _codexSnapshotHasBusyStatus(msg.data);
  if (!snapshotBusy) return false;
  const localBusy = _terminalViewportHasCodexBusyStatus(s) || _terminalBufferShowsCodexBusyStatus(s);
  if (localBusy) return false;
  if (protectedAt && Date.now() - protectedAt < 5 * 60 * 1000) return 'post-final-busy-regression';
  const reason = _snapshotRestoreReason(msg);
  const reasonSettled = /^status-bus:(?:idle|waiting_input|exited|completed|stopped)/i.test(reason);
  if (reasonSettled || _codexResolvedNonRunningStatus(s)) {
    return 'settled-busy-regression';
  }
  return false;
}

function _snapshotShouldRejectStaleData(s, msg, restoreSource) {
  if (!s || !msg || !msg.stale || !msg.data) return false;
  if (_snapshotSourceIsFinalExit(restoreSource)) return false;
  if (msg.allowStaleSnapshotData) return false;
  return true;
}

function _trimAllowedStaleSnapshotBeforeScrollbackClear(data) {
  const raw = String(data || '');
  const clearAt = raw.lastIndexOf('\x1b[3J');
  if (clearAt <= 0) return raw;
  const syncAt = raw.lastIndexOf('\x1b[?2026h', clearAt);
  const eraseAt = raw.lastIndexOf('\x1b[2J', clearAt);
  const start = Math.max(syncAt, eraseAt, clearAt);
  return '\x1b[0m' + raw.slice(start);
}

function _maybeRedrawClaudeTuiAfterRestart(s, msg) {
  if (!state._postRestart) return;
  if (!s || !s.term || s._postRestartClaudeRedrawDone || s._postRestartRedrawPending) return;
  const id = msg && msg.id;
  if (!id) return;
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return;
  if (!_claudeSnapshotRequiresExactCols(s, msg.data)) return;
  // Never SIGWINCH into an active stream — a live turn repaints on its own.
  if (s.writer && (s.writer.scheduled || s.writer._chunking || s.writer.queue)) return;
  // Consume the one-shot up front so this can fire at most once per restart.
  s._postRestartClaudeRedrawDone = true;
  s._postRestartRedrawPending = true;
  _markClientUiRefreshOutputSuppression(s);
  setTimeout(() => {
    s._postRestartRedrawPending = false;
    if (!s.term) return;
    if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return;
    if (s.writer && (s.writer.scheduled || s.writer._chunking || s.writer.queue)) return;
    _markClientUiRefreshOutputSuppression(s);
    _sendTerminalRestoreRequest(id, 'reflow', { cols: s.term.cols, rows: s.term.rows, redraw: true });
  }, 250);
}

// The 5s deferred blank check is the instrument (it must wait to see
// whether a frame filled the pane on its own) and stays; _blankSkipReflowTimer still
// coalesces overlapping checks. The auto-reflow send it used to fire when still blank is
// deleted, along with the ad-hoc _blankSkipReflowAt 30s cooldown -- replaced by the shared
// per-(session,site) episode dedup in _reportTerminalRenderDivergence.
function _scheduleBlankSnapshotSkipCheck(s, id, reason) {
  if (!s || !s.term || s._blankSkipReflowTimer) return;
  s._blankSkipReflowTimer = setTimeout(() => {
    s._blankSkipReflowTimer = null;
    if (!s.term || !_sessionVisibleForTerminalRestore(id)) return;
    // Frames filled the pane after all — the skip's bet paid off, nothing to repair.
    if (_terminalVisibleViewportHasProtectableContent(s, 80)) return;
    _reportTerminalRenderDivergence(s, id, 'blank-after-skip', 'blank-skip', { skipReason: reason || '' });
  }, SNAPSHOT_SKIP_BLANK_CHECK_MS);
}

function _resumeInputReadySignal(s) {
  if (!s) return undefined;
  const resume = s.resume || s.meta?.resume || null;
  const generation = Math.max(0, Number(resume?.generation || 0));
  if (generation > 0 && Number(s._resumeInputReadyGeneration || 0) === generation) return true;
  if (resume && Object.prototype.hasOwnProperty.call(resume, 'inputReady')) {
    return resume.inputReady === true;
  }
  if (resume?.detail && Object.prototype.hasOwnProperty.call(resume.detail, 'inputReady')) {
    return resume.detail.inputReady === true;
  }
  if (Object.prototype.hasOwnProperty.call(s, 'inputReady')) return s.inputReady === true;
  if (s.meta && Object.prototype.hasOwnProperty.call(s.meta, 'inputReady')) {
    return s.meta.inputReady === true;
  }
  return undefined;
}

// An input refusal
// whose reason is `terminal_input_read_only` IS the server telling this tab it is a secondary
// viewer (lib/terminal-input-prepared.js), but the client's own belief can still read 'owner', so
// its keyboard gate (index.html) never re-claims and every keystroke is dropped. The owner-revoked path voids the lease belief,
// sets access 'read-only' and re-claims when visible, so the NEXT keystroke converges. Refusal is
// truth, so this fires for any cause of the read-only reason without the client having to know it.
// Rate-limited to at most one revoke per session per 1000 ms (module-level Map -- a new `s._xxx`
// field would trip the stabilization-lint ownership registry). The dropped keystroke is not
// replayed; the toast key is unchanged, so the toast layer still owns its own re-arm cadence.
const INPUT_REFUSED_READ_ONLY_REVOKE_MS = 1000;
const _inputDroppedReadOnlyRevokeAt = new Map();

function onInputDropped(msg) {
  if (window.CTMPromptSubmission?.handleInputDropped?.(msg)) return true;
  const sessionId = String(msg?.id || '');
  const reason = String(msg?.reason || 'input_dropped');
  if (reason === 'terminal_input_read_only') {
    const now = Date.now();
    if (now - Number(_inputDroppedReadOnlyRevokeAt.get(sessionId) || 0) >= INPUT_REFUSED_READ_ONLY_REVOKE_MS) {
      _inputDroppedReadOnlyRevokeAt.set(sessionId, now);
      _onTerminalGeometryOwnerRevoked({ id: sessionId, reason: 'input-refused-read-only' });
    }
    toast('This tab is view-only for this session — type again to take control', {
      type: 'warning',
      key: `terminal-input-dropped:${sessionId}:${reason}`,
      sessionId,
    });
    return false;
  }
  // A `relay_link_lost` refusal of keys a held episode OWNS is not
  // a loss -- the hold carries that text and re-types it (one set of bytes,
  // two owners). The hub's relay input ledger refused the owner's keystrokes; the client's own hold
  // will deliver them. Drop it silently and record ONE metric with the byte count. Narrow by
  // construction: any other reason, and any session whose draft holds nothing, keeps the warning
  // below verbatim (the honest warning stays). The ownership rule lives in the draft module
  // (`heldOwnedInputBytes`, phase `held`/`releasing`/`not_sent`, or the release that just finished
  // until that machine's next link-state frame); this only asks it.
  if (reason === 'relay_link_lost') {
    try {
      const draft = state.sessions.get(sessionId)?._terminalAttachmentDraft;
      const Draft = (typeof window !== 'undefined' && window && window.TerminalAttachmentDraft) || null;
      const bytes = draft && Draft && typeof Draft.heldOwnedInputBytes === 'function'
        ? Draft.heldOwnedInputBytes(draft) : -1;
      if (bytes >= 0) {
        // The same ring + event shape index.html's `_terminalAttachmentMetric` (:11208) writes, so one
        // sink collects both; `bytes` is the composer text the episode owns, never the refusal's own
        // (absent) count.
        const safe = {
          event: 'held_owned_drop_suppressed', at: Date.now(), sessionId,
          reason, bytes, sessionOwned: true,
        };
        if (!Array.isArray(window.__ctmTerminalAttachmentMetrics)) window.__ctmTerminalAttachmentMetrics = [];
        window.__ctmTerminalAttachmentMetrics.push(safe);
        if (window.__ctmTerminalAttachmentMetrics.length > 100) window.__ctmTerminalAttachmentMetrics.shift();
        window.dispatchEvent(new CustomEvent('ctm:terminal-attachment-metric', { detail: safe }));
        // handled: no toast. true = "the message was consumed", matching the delegated handler above.
        return true;
      }
    } catch (_) { /* expected: a draft or metric fault must keep today's honest warning */ }
  }
  const copy = reason === 'pty-missing'
    ? 'Input was not sent because the terminal is unavailable'
    : reason === 'session_resume_blocked'
      ? 'Input was not sent because session resume is blocked'
      : 'Terminal input was not delivered';
  toast(copy, {
    type: 'warning',
    key: `terminal-input-dropped:${sessionId}:${reason}`,
    sessionId,
  });
  return false;
}

function onResumeInputReady(msg) {
  const sessionId = String(msg && msg.id || '');
  const s = state.sessions.get(sessionId);
  if (!s) return false;
  if (msg.resume) _applyResumeProjection(s, msg.resume);
  const currentGeneration = Math.max(0, Number((s.resume || s.meta?.resume)?.generation || 0));
  const incomingGeneration = Math.max(0, Number(msg.generation || msg.resume?.generation || currentGeneration));
  if (currentGeneration > 0 && incomingGeneration !== currentGeneration) return false;
  s._resumeInputReadyGeneration = incomingGeneration || currentGeneration;
  s._resumeInputReadyAt = Math.max(0, Number(msg.inputReadyAt || msg.at || Date.now()));
  _ensureResumeLoadingOverlay(s);
  return true;
}

function _applyResumeProjection(s, incoming) {
  if (!s || !incoming) return false;
  const RS = (typeof window !== 'undefined' && window.ResumeState) || null;
  if (!RS || typeof RS.acceptResumeProjection !== 'function') return false;
  const accepted = RS.acceptResumeProjection(s.resume || null, incoming);
  if (!accepted || accepted === s.resume) return false;
  s.resume = accepted;
  if (s.meta) s.meta.resume = accepted;
  if (accepted.inputReady === true || accepted.detail?.inputReady === true) {
    s._resumeInputReadyGeneration = Number(accepted.generation || 0);
  }
  if (accepted.phase === 'ready') {
    s.resumeLoading = false;
    if (s.meta) s.meta.resumeLoading = false;
    try { _maybeMarkTerminalViewReady(s, 'resume-lifecycle-ready'); } catch (_) {}
  } else if (accepted.phase === 'streaming') {
    // Surface readiness still clears the visual loading projection, but input remains gated by
    // the separate INPUT_READY signal for cold resumes.
    s.resumeLoading = false;
    if (s.meta) s.meta.resumeLoading = false;
  } else {
    s.resumeLoading = true;
    if (s.meta) s.meta.resumeLoading = true;
  }
  // The resume lifecycle never changes
  // the session surface. It used to call `setSessionView(id, 'terminal', {source:'resume-lifecycle'})` on
  // every phase in preparing|spawning|loading|streaming|awaiting_user, which threw a Conv reader onto the
  // terminal and then overrode their click on the next phase message.
  // The one real need that rule served -- an agent waiting for an answer in the terminal --
  // is now a chrome notice on the Conv surface (see `_syncConversationResumeNotice` below).
  if (typeof _syncConversationResumeNotice === 'function') {
    try { _syncConversationResumeNotice(s.id || s._id, accepted.phase); } catch (_) { /* expected: a notice-render fault must never break the resume projection */ }
  }
  _renderResumeOptionStrip(s);
  try { _ensureResumeLoadingOverlay(s); } catch (_) {}
  return true;
}

// While a resume is `awaiting_user`
// (the CLI is asking a question in the terminal) and the reader is on Conv, show a notice in the Conv
// chrome with an "Open Terminal" action. It replaces the old forced switch without taking the
// pane: it lives in `.conversation-chrome`, a flex sibling ABOVE the scroller, so it never shifts the
// reading position, and it clears as soon as the phase leaves `awaiting_user`.
// It lives here rather than stream-view.js because stream-view.js is line-frozen
// (packages/ctm/lint/file-size-freeze.json: 6847) and may only shrink; this file is not frozen. The
// chrome comes from `_ensureConversationChrome` (stream-view.js, a classic script, so a page global).
function _syncConversationResumeNotice(sessionId, phase) {
  if (!sessionId || typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
  const convView = document.querySelector(`.conversation-view[data-session-id="${CSS.escape(sessionId)}"]`);
  if (!convView) return;
  const ensureChrome = (typeof window !== 'undefined' && typeof window._ensureConversationChrome === 'function')
    ? window._ensureConversationChrome : null;
  const chrome = ensureChrome ? ensureChrome(convView) : null;
  if (!chrome) return; // never append into the scroller
  const existing = Array.from(chrome.querySelectorAll?.(':scope > .conversation-resume-notice') || []);
  if (String(phase) !== 'awaiting_user') {
    for (const node of existing) node.remove();
    return;
  }
  // Exactly one node: keep the first and drop any strays a previous layout could have left behind.
  for (const extra of existing.slice(1)) extra.remove();
  if (existing[0]) return;
  const notice = document.createElement('div');
  notice.className = 'conversation-resume-notice';
  notice.dataset.conversationResumeNotice = 'awaiting_user';
  notice.setAttribute('role', 'status');
  const label = document.createElement('span');
  label.className = 'conversation-resume-notice-text';
  label.textContent = 'The agent is waiting for an answer in the terminal.';
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'conversation-resume-notice-action mini-btn';
  action.textContent = 'Open Terminal';
  // A real user action: `remember` keeps its default, so this writes the durable preference like any
  // other Term/Conv toggle click would.
  action.addEventListener('click', () => {
    try {
      if (typeof setSessionView === 'function') setSessionView(sessionId, 'terminal', { source: 'resume-notice' });
    } catch (_) {}
  });
  notice.appendChild(label);
  notice.appendChild(action);
  chrome.appendChild(notice);
}
if (typeof window !== 'undefined') window._syncConversationResumeNotice = _syncConversationResumeNotice;

function onResumeState(msg) {
  const sessionId = String(msg && msg.id || '');
  const s = state.sessions.get(sessionId);
  if (!s) {
    if (sessionId && msg?.resume) {
      const previous = _pendingResumeProjections.get(sessionId);
      const RS = (typeof window !== 'undefined' && window.ResumeState) || null;
      const accepted = RS?.acceptResumeProjection
        ? RS.acceptResumeProjection(previous?.resume || null, msg.resume)
        : msg.resume;
      if (accepted && accepted !== previous?.resume) {
        _pendingResumeProjections.set(sessionId, { resume: accepted });
        while (_pendingResumeProjections.size > 256) {
          _pendingResumeProjections.delete(_pendingResumeProjections.keys().next().value);
        }
      }
    }
    return;
  }
  _applyResumeProjection(s, msg.resume);
}
