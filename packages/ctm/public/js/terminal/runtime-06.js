'use strict';

function _replayDeferredSecondarySnapshotAfterInput(s, id) {
  const deferred = s?._secondarySnapshotDeferred;
  const pending = s?._secondarySnapshotRecovery;
  if (!deferred || !pending || !id) return false;
  if (s._viewerRole !== 'secondary'
      || Number(deferred.socketGeneration || 0) !== Number(state._socketGeneration || 0)
      || Number(deferred.socketGeneration || 0) !== Number(pending.socketGeneration || 0)
      || Number(deferred.dirtyGeneration || 0) < Number(pending.dirtyGeneration || 0)) {
    _clearDeferredSecondarySnapshot(s);
    return false;
  }
  if (_terminalRecentUserInputActive(s)
      || (_terminalInputDraftHasContent(s) && _activeTerminalHasFocus(s))) return false;
  const message = deferred.message;
  _clearDeferredSecondarySnapshot(s);
  onSnapshot(message);
  return true;
}

function _completeSecondarySnapshotRecovery(s, msg, restoreSource) {
  const pending = s?._secondarySnapshotRecovery;
  if (!pending || String(restoreSource || '') !== 'secondary-push') return false;
  if (Number(msg?.socketGeneration || 0) !== Number(pending.socketGeneration || 0)) return false;
  if (Number(pending.socketGeneration || 0) !== Number(state._socketGeneration || 0)) return false;
  if (Number(msg?.dirtyGeneration || 0) < Number(pending.dirtyGeneration || 0)) return false;
  _clearSecondarySnapshotRecovery(s);
  s._serverDroppedOutput = false;
  s._stateSyncAuthoritativeRecoveryDirtyGeneration = 0;
  s._needsAuthoritativeSnapshot = false;
  s._needsLifecycleSnapshot = false;
  s._cachedSnapshotDirty = false;
  s._snapshotPending = null;
  if (s.writer) s.writer._queueTruncated = false;
  _clearAuthoritativeSnapshotRecovery(s);
  _terminalRenderCheckFullyRendered(s, 'secondary-snapshot-authoritative-recovery');
  return true;
}

function _settleSnapshotRecoveryDebt(s, options) {
  if (!s) return false;
  const correlatedSecondaryRecovery = options?.correlatedSecondaryRecovery === true;
  const secondarySettled = options?.secondarySettled === true;
  // Snapshot restoration is asynchronous. A response can be admitted as the
  // secondary authority, then become obsolete while its xterm write is in
  // flight because a newer dirty generation or primary promotion creates a
  // different recovery owner. Never let that stale callback clear the newer
  // primary token or the durable flags used by the legacy/kill-switch path.
  if (correlatedSecondaryRecovery && !secondarySettled) return false;
  // In activation-v2 the tokenized keyframe is the only frame that can settle
  // this obligation. A concurrently pushed clean/reflow snapshot may paint its
  // own projection, but it cannot cancel the token or erase its durable debt.
  if (s._stateSyncAuthoritativeRecovery) {
    s._serverDroppedOutput = true;
    return false;
  }
  if (s._secondarySnapshotRecovery) {
    s._serverDroppedOutput = true;
    return false;
  }
  s._serverDroppedOutput = false;
  s._needsAuthoritativeSnapshot = false;
  s._needsLifecycleSnapshot = false;
  if (s.writer) s.writer._queueTruncated = false;
  _clearAuthoritativeSnapshotRecovery(s);
  return true;
}

function _markStateSyncAuthoritativeRecoveryDebt(s, reason) {
  if (!s) return 0;
  const generation = Number(s._stateSyncAuthoritativeRecoveryDebtGeneration || 0) + 1;
  s._stateSyncAuthoritativeRecoveryDebtGeneration = generation;
  s._stateSyncAuthoritativeRecoveryDebtReason = String(reason || 'terminal-dirty').slice(0, 80);
  return generation;
}

// Post-reset stand-in for the deleted activation-V2 ownership test: a session whose state-sync route
// is live on the current socket owns its own data recovery through correlated keyframes
// (_requestStateSyncAuthoritativeRecovery); legacy snapshot/reflow replay is for sessions with no
// live route. The predicate was deleted and every recovery site silently fell back to legacy.
function _stateSyncRouteOwnsRecovery(s) {
  const generation = Number(s?._stateSyncSequenceSocketGeneration || 0);
  return !!(s && s.term && generation > 0 && generation === Number(state._socketGeneration || 0)
    && s._terminalBootstrapPending !== true);
}

function _requestStateSyncAuthoritativeRecovery(s, id, reason, extra) {
  const mayCreateBeforeActivation = extra?.allowBeforeActivation === true
    && extra?.deferUntilVisible === true;
  const mayCreateAfterActivationFailure = extra?.allowAfterActivationFailure === true;
  if (!s || !s.term || !id || s._terminalBootstrapPending === true
      || (!mayCreateBeforeActivation && !mayCreateAfterActivationFailure
        && Number(s._stateSyncSequenceSocketGeneration || 0) !== Number(state._socketGeneration || 0))) return false;
  const cols = Number(extra?.cols || s.term.cols || 0);
  const rows = Number(extra?.rows || s.term.rows || 0);
  if (!(cols > 0) || !(rows > 0)) return false;
  const socketGeneration = Number(state._socketGeneration || 0);
  const processGeneration = Number(s._terminalProcessGeneration || 0);
  const debtGeneration = Number(s._stateSyncAuthoritativeRecoveryDebtGeneration || 0);
  const minimumFrameSeq = _stateSyncRecoveryMinimumFrameSeq(s, socketGeneration);
  const current = s._stateSyncAuthoritativeRecovery;
  if (current
      && Number(current.socketGeneration || 0) === socketGeneration
      && Number(current.processGeneration || 0) === processGeneration
      && Number(current.cols || 0) === cols
      && Number(current.rows || 0) === rows
      && Number(current.debtGeneration || 0) === debtGeneration
      && Number(current.minimumFrameSeq || 0) === minimumFrameSeq
      && Date.now() - Number(current.requestedAt || 0) < 12000) {
    return true;
  }
  const sequence = Number(s._stateSyncAuthoritativeRecoverySequence || 0) + 1;
  const requestToken = `authoritative-v2:${socketGeneration}:${sequence}:${Date.now().toString(36)}`.slice(0, 128);
  s._stateSyncAuthoritativeRecoverySequence = sequence;
  s._stateSyncAuthoritativeRecovery = {
    requestToken,
    socketGeneration,
    processGeneration,
    cols,
    rows,
    debtGeneration,
    minimumFrameSeq,
    dirtyGeneration: Math.max(
      0,
      Number(extra?.dirtyGeneration || 0),
      Number(s._stateSyncAuthoritativeRecoveryDirtyGeneration || 0),
    ),
    requestedAt: Date.now(),
    reason: String(reason || 'terminal-dirty').slice(0, 80),
  };
  s._authoritativeRecoveryRequestedAt = Date.now();
  s._authoritativeRecoveryInFlight = extra?.deferUntilVisible !== true;
  s._authoritativeRecoveryReason = String(reason || 'terminal-dirty');
  if (extra?.deferUntilVisible === true) {
    s._stateSyncAuthoritativeRecovery.waitingForVisibility = true;
    _clearStateSyncKeyframeRequest(s);
    return true;
  }
  _sendTerminalResizeIfChanged(s, id, `${reason || 'reflow'}-restore-request`, {
    force: true,
    cols,
    rows,
    emitSite: `${reason || 'reflow'}-restore-request`,
  });
  // A recovery token owns its retry lineage. Do not let an older coalesced request
  // fire later with a token that can no longer satisfy this obligation.
  _clearStateSyncKeyframeRequest(s);
  _requestStateSyncKeyframe(id, { claimVisible: true, requestToken });
  return true;
}

function _clearStateSyncAuthoritativeRecovery(s) {
  if (!s) return false;
  const hadPending = !!s._stateSyncAuthoritativeRecovery;
  s._stateSyncAuthoritativeRecovery = null;
  _clearStateSyncKeyframeRequest(s);
  s._authoritativeRecoveryInFlight = false;
  s._authoritativeRecoveryReason = '';
  return hadPending;
}

// _authoritativeRecoveryTimer/_authoritativeRecoveryRetryTimer
// dropped from hadResources and the clear -- they were exclusively owned by the deleted
// _scheduleAuthoritativeSnapshotRecovery setTimeout loop and are never set any more.
function _clearTerminalRecoveryProtocolResources(s) {
  if (!s) return false;
  const hadResources = !!(
    s._stateSyncAuthoritativeRecovery
    || s._secondarySnapshotRecovery
    || s._secondarySnapshotDeferred
    || s._inputSettleRecheckTimer
  );
  _clearStateSyncAuthoritativeRecovery(s);
  _clearSecondarySnapshotRecovery(s);
  clearTimeout(s._inputSettleRecheckTimer);
  s._inputSettleRecheckTimer = null;
  return hadResources;
}

function _clearTerminalRecoveryForSocketClose(s) {
  if (!s) return false;
  const hadProtocolDebt = !!(
    s._stateSyncAuthoritativeRecovery
    || s._secondarySnapshotRecovery
    || s._secondarySnapshotDeferred
  );
  if (hadProtocolDebt) {
    // Idle-render recovery intentionally has no legacy snapshot flags while its
    // token is live. Promote the obligation before discarding old-socket state
    // so the replacement activation can reconstruct a current fenced owner.
    s._needsAuthoritativeSnapshot = true;
  }
  const cleared = _clearTerminalRecoveryProtocolResources(s);
  return hadProtocolDebt || cleared;
}

function _completeStateSyncAuthoritativeRecovery(s, msg) {
  const pending = s?._stateSyncAuthoritativeRecovery;
  if (!pending || Number(msg?.baseSeq || 0) !== 0) return false;
  const tokenMatches = String(msg.requestToken || '') === String(pending.requestToken || '');
  if (!tokenMatches) return false;
  if (Number(msg.socketGeneration || 0) !== Number(pending.socketGeneration || 0)) return false;
  if (Number(state._socketGeneration || 0) !== Number(pending.socketGeneration || 0)) return false;
  if (Number(pending.processGeneration || 0) > 0
      && Number(msg.processGeneration || 0) !== Number(pending.processGeneration || 0)) return false;
  if (Number(pending.processGeneration || 0) > 0
      && Number(s._terminalProcessGeneration || 0) !== Number(pending.processGeneration || 0)) return false;
  if (Number(pending.debtGeneration || 0)
      !== Number(s._stateSyncAuthoritativeRecoveryDebtGeneration || 0)) return false;
  if (Number(msg.seq || 0) < Number(pending.minimumFrameSeq || 0)) return false;
  // A correlated response can arrive after local fitting changed the grid.
  // Retarget that debt before checking the obsolete request dimensions.
  if (Number(s.term?.cols || 0) !== Number(pending.cols || 0)
      || Number(s.term?.rows || 0) !== Number(pending.rows || 0)) {
    _markStateSyncAuthoritativeRecoveryDebt(s, 'terminal-grid-changed');
    _requestStateSyncAuthoritativeRecovery(s, s._id || msg.id, 'terminal-grid-changed', {
      cols: Number(s.term?.cols || 0),
      rows: Number(s.term?.rows || 0),
    });
    return false;
  }
  if (Number(msg.cols || 0) !== Number(pending.cols || 0)
      || Number(msg.rows || 0) !== Number(pending.rows || 0)) return false;
  _clearStateSyncAuthoritativeRecovery(s);
  s._serverDroppedOutput = false;
  s._stateSyncAuthoritativeRecoveryDirtyGeneration = 0;
  s._needsAuthoritativeSnapshot = false;
  s._needsLifecycleSnapshot = false;
  s._cachedSnapshotDirty = false;
  s._snapshotPending = null;
  if (s.writer) s.writer._queueTruncated = false;
  _clearAuthoritativeSnapshotRecovery(s);
  _terminalRenderCheckFullyRendered(s, 'state-sync-authoritative-recovery');
  return true;
}

function _settleOrResumeTransferredStateSyncRecovery(s, id) {
  const pending = s?._stateSyncAuthoritativeRecovery;
  if (!pending || pending.transferredToActivation !== true) return false;
  s._stateSyncAuthoritativeRecovery = null;
  return _requestStateSyncAuthoritativeRecovery(s, id, 'bootstrap-recovery', {
    cols: Number(s.term?.cols || 0),
    rows: Number(s.term?.rows || 0),
  });
}

function _unwindTransferredStateSyncRecovery(s, id, activationEpoch, reason) {
  const pending = s?._stateSyncAuthoritativeRecovery;
  if (!pending || pending.transferredToActivation !== true
      || Number(pending.activationEpoch || 0) !== Number(activationEpoch || 0)) return false;
  const dirtyGeneration = Math.max(0, Number(pending.dirtyGeneration || 0));
  s._stateSyncAuthoritativeRecoveryDirtyGeneration = Math.max(
    Number(s._stateSyncAuthoritativeRecoveryDirtyGeneration || 0),
    dirtyGeneration,
  );
  s._stateSyncAuthoritativeRecovery = null;
  _clearStateSyncKeyframeRequest(s);
  const hidden = reason === 'tab-hidden'
    || document.visibilityState !== 'visible'
    || (state.activeTab !== id && !isSessionVisibleInSplit(id));
  const requested = _requestStateSyncAuthoritativeRecovery(
    s,
    id,
    `activation-exit:${String(reason || 'unknown').slice(0, 48)}`,
    {
      cols: Number(s.term?.cols || 0),
      rows: Number(s.term?.rows || 0),
      dirtyGeneration,
      ...(hidden ? {
        deferUntilVisible: true,
        allowBeforeActivation: true,
      } : {
        allowAfterActivationFailure: true,
      }),
    },
  );
  if (requested && s._stateSyncAuthoritativeRecovery) {
    s._stateSyncAuthoritativeRecovery.activationExitEpoch = Number(activationEpoch || 0);
    s._stateSyncAuthoritativeRecovery.activationExitReason = String(reason || 'unknown').slice(0, 80);
  }
  return requested;
}



function _sessionVisibleForTerminalRestore(id) {
  if (!id) return false;
  return state.activeTab === id || !!(state.splitRoot && isSessionVisibleInSplit(id));
}













function saveClientProfileFromInputs() {
  const nameEl = document.getElementById('instance-profile-name-input');
  const endpointEl = document.getElementById('instance-profile-endpoint-input');
  const endpoint = _normalizeClientProfileEndpoint(endpointEl && endpointEl.value);
  if (!endpoint) {
    toast('Enter a valid CTM endpoint URL', { type: 'warning', title: 'CTM Endpoint' });
    if (endpointEl) endpointEl.focus();
    return;
  }
  _upsertClientProfile({
    name: String((nameEl && nameEl.value) || endpoint).trim() || endpoint,
    endpoint,
    endpoints: [{ url: endpoint, via: _profileEndpointVia(endpoint, 'hosted') }],
    kind: endpoint === window.location.origin ? ((_currentInstanceManifest && _currentInstanceManifest.executionHost && _currentInstanceManifest.executionHost.kind) || 'local') : 'hosted',
    role: 'primary',
    expectedInstanceId: endpoint === window.location.origin && _currentInstanceManifest ? String(_currentInstanceManifest.instanceId || '') : '',
    lastSeenAt: new Date().toISOString(),
  });
  if (nameEl) nameEl.value = '';
  if (endpointEl) endpointEl.value = '';
  _renderInstanceProfileMenu();
  toast('Endpoint profile saved', { type: 'success', title: 'CTM Endpoint' });
}

function _sessionHasLiveTerminalControl(s) {
  if (!s) return false;
  if (s.term && !_sessionRestoreDeferred(s)) return true;
  const caps = s.meta && s.meta.agentCapabilities;
  if (!caps || typeof caps !== 'object') return !!s.term;
  return caps.terminalControl !== false || caps.terminalInput !== false;
}


function _terminalInputDraftState(s) {
  if (!s) return null;
  if (!s._terminalInputDraft) s._terminalInputDraft = { text: '' };
  return s._terminalInputDraft;
}

function _terminalInputDraftRegisterImageAttachment(st, transportText, label, offset) {
  if (!st || typeof st !== 'object') return false;
  const transport = String(transportText || '');
  const displayLabel = String(label || '');
  if (!transport || !/^\[Image #\d+\]$/i.test(displayLabel)) return false;
  if (!Array.isArray(st.imageAttachments)) st.imageAttachments = [];
  st.imageAttachments.push({
    transportText: transport,
    label: displayLabel,
    offset: Number.isInteger(offset) ? offset : String(st.text || '').length,
  });
  return true;
}

function _terminalInputDraftSubmittedDisplayText(st) {
  let text = String(st && st.text || '');
  const attachments = Array.isArray(st && st.imageAttachments) ? st.imageAttachments : [];
  const replacements = attachments
    .map(att => ({
      transportText: String(att && att.transportText || ''),
      label: String(att && att.label || ''),
      offset: Number(att && att.offset),
    }))
    .filter(att => att.transportText && /^\[Image #\d+\]$/i.test(att.label) && Number.isInteger(att.offset))
    .sort((a, b) => b.offset - a.offset);
  for (const att of replacements) {
    if (att.offset < 0 || text.slice(att.offset, att.offset + att.transportText.length) !== att.transportText) continue;
    text = text.slice(0, att.offset) + att.label + text.slice(att.offset + att.transportText.length);
  }
  return text;
}

function _terminalInputDraftHasContent(s) {
  const st = _terminalInputDraftState(s);
  return !!(st && st.text.length > 0);
}

function _terminalInputEditingActive(s) {
  return !!(s && Date.now() < Number(s._terminalInputEditingUntil || 0));
}

function _terminalRecentUserInputActive(s) {
  return !!(s && (Date.now() - Number(s._lastTerminalInputAt || 0) < TERMINAL_RECONCILE_INPUT_HOLD_MS));
}

function _terminalInputDisplayHoldActive(s) {
  if (!s || !s.term) return false;
  if (!_terminalInputDraftHasContent(s) && !_terminalInputEditingActive(s)) return false;
  if (_activeTerminalHasFocus(s)) return true;
  const id = s._id || '';
  return !!(id && (state.activeTab === id || isSessionVisibleInSplit(id)));
}

function _terminalInputOwnsViewport(s) {
  if (!s || !s.term || !_activeTerminalHasFocus(s)) return false;
  if (_terminalInputDraftHasContent(s) || _terminalInputEditingActive(s)) return true;
  if (_clientAgentTypeForSession(s) !== 'codex') return false;
  return !!(
    _codexNativeComposerInputActive(s) ||
    _codexNativeComposerPredictedActive(s) ||
    _codexNativeComposerEditingActive(s) ||
    _codexNativeComposerProviderNavigationActive(s) ||
    _ctmCodexNativePendingCompletionActive(s)
  );
}

function _codexNativeDraftClearedViewportHoldActive(s) {
  return !!(s &&
    _clientAgentTypeForSession(s) === 'codex' &&
    Date.now() < Number(s._codexNativeDraftClearedViewportHoldUntil || 0));
}

function _codexNativeDraftClearedViewportHoldRemainingMs(s) {
  if (!(s && _clientAgentTypeForSession(s) === 'codex')) return 0;
  return Math.max(0, Number(s._codexNativeDraftClearedViewportHoldUntil || 0) - Date.now());
}

function _terminalProviderViewportMutationBlocked(s) {
  if (!s || !s.term) return false;
  return _terminalInputOwnsViewport(s) ||
    _codexNativeDraftClearedViewportHoldActive(s) ||
    _codexNativeComposerLayoutHoldActive(s) ||
    _claudeTuiResizeHoldActive(s);
}

function _terminalInputDraftEscapeEnd(input, index) {
  const text = String(input || '');
  const i = Math.max(0, Number(index) || 0);
  const next = text[i + 1];
  if (!next) return i + 1;

  // CSI: ESC [ ... final-byte. Arrow keys, delete, home/end, bracketed paste
  // wrappers, and cursor movement all arrive here and must not mutate prompt
  // draft text.
  if (next === '[') {
    for (let j = i + 2; j < text.length; j += 1) {
      const code = text.charCodeAt(j);
      if (code >= 0x40 && code <= 0x7e) return j + 1;
    }
    return text.length;
  }

  // OSC: ESC ] ... BEL or ST.
  if (next === ']') {
    for (let j = i + 2; j < text.length; j += 1) {
      if (text[j] === '\x07') return j + 1;
      if (text[j] === '\x1b' && text[j + 1] === '\\') return j + 2;
    }
    return text.length;
  }

  // DCS/PM/APC strings: ESC P / ESC ^ / ESC _ ... ST.
  if (next === 'P' || next === '^' || next === '_') {
    for (let j = i + 2; j < text.length; j += 1) {
      if (text[j] === '\x1b' && text[j + 1] === '\\') return j + 2;
    }
    return text.length;
  }

  // SS3: ESC O final-byte. Some terminals use this for arrows/function keys.
  if (next === 'O') {
    for (let j = i + 2; j < text.length; j += 1) {
      const code = text.charCodeAt(j);
      if (code >= 0x40 && code <= 0x7e) return j + 1;
    }
    return text.length;
  }

  // Two-byte escape functions, Alt-key prefixes, or bare Escape. They are
  // terminal controls, not text typed into the prompt.
  return Math.min(text.length, i + 2);
}

function _terminalInputEscapeSequenceAt(input, index) {
  const text = String(input || '');
  const i = Math.max(0, Number(index) || 0);
  if (text[i] !== '\x1b') return null;
  const end = _terminalInputDraftEscapeEnd(text, i);
  return { sequence: text.slice(i, end), end };
}

function _terminalInputIsCursorNavigationSequence(sequence) {
  const seq = String(sequence || '');
  if (!seq) return false;
  if (/^\x1bO[ABCDHF]$/.test(seq)) return true;
  if (/^\x1b\[[0-9;?]*[ABCDHF]$/.test(seq)) return true;
  if (/^\x1b\[(?:1|4|5|6|7|8)(?:;[0-9]+)?~$/.test(seq)) return true;
  return false;
}

function _terminalInputIsTextEditingSequence(sequence) {
  const seq = String(sequence || '');
  if (!seq) return false;
  return /^\x1b\[[0-9;?]*3~$/.test(seq);
}

function _terminalInputIsPureCursorNavigation(data) {
  const input = String(data || '');
  if (!input) return false;
  let sawNavigation = false;
  for (let i = 0; i < input.length;) {
    const ch = input[i];
    if (ch !== '\x1b') return false;
    const seq = _terminalInputEscapeSequenceAt(input, i);
    if (!seq) return false;
    if (!_terminalInputIsCursorNavigationSequence(seq.sequence)) return false;
    sawNavigation = true;
    i = seq.end;
  }
  return sawNavigation;
}

function _terminalInputHasDraftEdit(data) {
  const input = String(data || '');
  if (!input) return false;
  for (let i = 0; i < input.length;) {
    const ch = input[i];
    if (ch === '\x1b') {
      const seq = _terminalInputEscapeSequenceAt(input, i);
      if (!seq) {
        i += 1;
        continue;
      }
      if (_terminalInputIsTextEditingSequence(seq.sequence)) return true;
      i = seq.end;
      continue;
    }
    if (ch === '\r' || ch === '\n' || ch === '\x03' || ch === '\x04') return false;
    if (ch === '\x7f' || ch === '\b' || ch === '\x17' || ch === '\x15') return true;
    if (ch === '\t') return true;
    if (ch >= ' ' && ch !== '\x7f') return true;
    i += 1;
  }
  return false;
}

function _terminalInputDraftApplyBytes(current, data) {
  const input = String(data || '');
  let text = String(current || '');
  for (let i = 0; i < input.length;) {
    const ch = input[i];
    if (ch === '\x1b') {
      i = _terminalInputDraftEscapeEnd(input, i);
      continue;
    }
    if (ch === '\r' || ch === '\n' || ch === '\x03' || ch === '\x04' || ch === '\x15') {
      text = '';
      i += 1;
      continue;
    }
    if (ch === '\x17') {
      text = text.replace(/\s*\S+\s*$/, '');
      i += 1;
      continue;
    }
    if (ch === '\x7f' || ch === '\b') {
      text = text.slice(0, -1);
      i += 1;
      continue;
    }
    if (ch !== '\t' && ch >= ' ') text += ch;
    i += 1;
  }
  return text;
}

function _terminalInputDraftApplyCodexNativeCompletion(s, current) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return '';
  const info = _terminalInputDraftTrailingNativeToken(current);
  if (!info) return '';
  const completionName = _ctmCodexNativeVisibleSkillCompletionName(s);
  if (!completionName) {
    _ctmCodexNativeNotePendingCompletion(s, info);
    const now = Date.now();
    s._codexNativeCompletionPrimeUntil = Math.max(
      Number(s._codexNativeCompletionPrimeUntil || 0),
      now + 3000
    );
    s._codexNativeVisiblePromptPrimeUntil = Math.max(
      Number(s._codexNativeVisiblePromptPrimeUntil || 0),
      now + CODEX_NATIVE_VISIBLE_PROMPT_PRIME_MS
    );
    _codexNativeComposerCancelSemanticPreview(s, 'pending-completion-provider-owned');
    return '';
  }
  _ctmCodexNativeClearPendingCompletion(s, 'visible-completion-applied');
  const typedName = info.token.slice(1).toLowerCase();
  if (typedName && !completionName.toLowerCase().startsWith(typedName)) return '';
  const trigger = info.token[0] === '/' ? '/' : '$';
  return info.before + trigger + completionName + ' ';
}

function _terminalInputDraftApplyCodexNativeBytes(s, current, data, opts) {
  const input = String(data || '');
  if (!input.includes('\t') || !s || _clientAgentTypeForSession(s) !== 'codex') {
    if (opts && opts.preview) {
      // A preview must not mutate the pending completion: every preview of the
      // same keystroke would otherwise append its printable bytes to the recorded
      // suffix again (the accepted draft came back with each key repeated ~7x).
      if (s && _ctmCodexNativePendingCompletionActive(s) && !_terminalInputEndsDraft(input) &&
          !_codexComposerInputRemovesDraftText(input) && _codexComposerInputAddsPrintableDraftText(input)) {
        return String(current || '');
      }
    } else if (s && _ctmCodexNativePendingCompletionActive(s)) {
      if (_terminalInputEndsDraft(input)) {
        _ctmCodexNativeClearPendingCompletion(s, 'pending-completion-ended');
      } else if (_codexComposerInputRemovesDraftText(input)) {
        _ctmCodexNativeClearPendingCompletion(s, 'pending-completion-edited');
      } else if (_codexComposerInputAddsPrintableDraftText(input)) {
        _ctmCodexNativeRecordPendingCompletionSuffix(s, input);
        return String(current || '');
      }
    }
    return _terminalInputDraftApplyBytes(current, input);
  }
  let text = String(current || '');
  let segment = '';
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch !== '\t') {
      segment += ch;
      continue;
    }
    if (segment) {
      text = _terminalInputDraftApplyBytes(text, segment);
      segment = '';
    }
    const completed = _terminalInputDraftApplyCodexNativeCompletion(s, text);
    if (completed) {
      text = completed;
      s._codexNativeCompletionAppliedAt = Date.now();
      s._codexNativeCompletionPrimeUntil = Math.max(Number(s._codexNativeCompletionPrimeUntil || 0), Date.now() + 3000);
      s._codexNativeVisiblePromptPrimeUntil = Math.max(Number(s._codexNativeVisiblePromptPrimeUntil || 0), Date.now() + CODEX_NATIVE_VISIBLE_PROMPT_PRIME_MS);
    }
  }
  if (segment) text = _terminalInputDraftApplyBytes(text, segment);
  return text;
}

function _terminalInputDraftPreview(s, data) {
  const st = _terminalInputDraftState(s);
  return _terminalInputDraftApplyCodexNativeBytes(s, String(st && st.text || ''), data, { preview: true });
}

function _codexComposerInputAddsPrintableDraftText(data) {
  const input = String(data || '');
  if (!input) return false;
  for (let i = 0; i < input.length;) {
    const ch = input[i];
    if (ch === '\x1b') {
      i = _terminalInputDraftEscapeEnd(input, i);
      continue;
    }
    if (ch === '\t') {
      i += 1;
      continue;
    }
    if (ch >= ' ' && ch !== '\x7f') return true;
    i += 1;
  }
  return false;
}

function _codexInputEndsComposer(data) {
  return _terminalInputEndsDraft(data);
}

function _terminalInputSubmitsComposer(s, data) {
  if (!s) return window.TerminalPasteClassify.containsSubmitNewline(data);
  if (!s._terminalPasteBoundary) s._terminalPasteBoundary = window.TerminalPasteClassify.createPasteBoundaryTracker();
  return s._terminalPasteBoundary.observe(data).submitNewline;
}

function _terminalInputEndsDraft(data) {
  const text = window.TerminalPasteClassify.stripBracketedPaste(data);
  return window.TerminalPasteClassify.containsSubmitNewline(data) ||
    text.includes('\x03') ||
    text.includes('\x04') ||
    text.includes('\x15');
}

function _clearCodexNativeComposerState(s, reason) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return;
  const st = _terminalInputDraftState(s);
  const why = String(reason || '');
  const now = Date.now();
  if (/ended-composer|submitted|enter/i.test(why)) {
    // After submit, Codex often keeps or redraws the submitted prompt line while
    // the turn is busy. That row is transcript/output, not an active composer.
    const submitted = _ctmPromptDraftText(_terminalInputDraftSubmittedDisplayText(st));
    if (submitted) {
      s._codexNativeComposerSubmittedDraft = submitted;
      s._codexNativeComposerSubmittedAt = now;
    }
    s._codexNativeComposerSuppressVisiblePrimeAfterSubmit = true;
    s._codexNativeComposerSubmittedAt = Math.max(Number(s._codexNativeComposerSubmittedAt || 0), now);
    const sid = s._id || s.id || '';
    if (s.term && sid) {
      _scheduleCodexSubmittedPromptRowReconcile(sid, 'submitted-composer-cleared', { delayMs: 220 });
    }
  }
  if (st) {
    st.text = '';
    st.imageAttachments = [];
  }
  s._terminalInputEditingUntil = 0;
  s._codexNativeComposerPredictedActiveUntil = 0;
  s._codexNativeComposerEditingUntil = 0;
  s._codexNativeVisiblePromptPrimeUntil = 0;
  s._codexNativeCompletionPrimeUntil = 0;
  s._codexNativeComposerClearReason = reason || '';
  s._codexNativeComposerClearedAt = now;
  if (s._codexNativeComposerMaintenanceTimer) {
    clearTimeout(s._codexNativeComposerMaintenanceTimer);
    s._codexNativeComposerMaintenanceTimer = null;
  }
  if (s._codexNativeComposerCursorRepairTimer) {
    clearTimeout(s._codexNativeComposerCursorRepairTimer);
    s._codexNativeComposerCursorRepairTimer = null;
  }
  s._codexNativeComposerCursorRepairSeq = '';
  s._codexNativeComposerCursorRepairDraft = '';
  s._codexNativeSemanticPreviewDraft = '';
  s._codexNativeSemanticPreviewAt = 0;
  s._codexNativeSemanticPreviewLastLen = 0;
  if (s._codexNativeSemanticPreviewTimer) {
    clearTimeout(s._codexNativeSemanticPreviewTimer);
    s._codexNativeSemanticPreviewTimer = null;
  }
  s._codexNativeSemanticPreviewSeq = 0;
  if (s._codexNativeComposerProviderNavigationTimer) {
    clearTimeout(s._codexNativeComposerProviderNavigationTimer);
    s._codexNativeComposerProviderNavigationTimer = null;
  }
  s._codexNativeComposerProviderNavigationActive = false;
  s._codexNativeComposerProviderNavigationReason = '';
  s._codexNativeComposerProviderNavigationAt = 0;
  s._codexNativeComposerProviderNavigationDeadlineAt = 0;
  _ctmCodexNativeClearPendingCompletion(s, 'composer-state-cleared');
}

function _codexNativeOutputLogicalLines(data) {
  const segmented = String(data || '')
    .replace(/\x1b\[[0-9;?]*[HfJK]/g, '\n')
    .replace(/\r/g, '\n');
  return _stripAnsiForStatusLines(segmented)
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

function _codexNativeOutputRawLogicalLines(data) {
  return String(data || '')
    .replace(/\x1b\[[0-9;?]*[HfJK]/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

function _codexNativeSkillRawLineHasSelectionBg(line) {
  return /\x1b\[(?:[0-9;]*;)?48;5;(?:237|238)(?:;[0-9]*)?m/.test(String(line || ''));
}

function _codexNativeComposerNoteProviderNavigation(s, reason) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return false;
  const now = Date.now();
  _clearCodexComposerEchoSettleTimer(s);
  if (/^codex-composer-(?:reflow|echo-settle)$/.test(String(s._terminalPaintNudgeReason || ''))) {
    _cancelTerminalPaintNudge(s, 'codex-provider-navigation');
  }
  s._codexNativeComposerProviderNavigationActive = true;
  s._codexNativeComposerProviderNavigationReason = reason || 'provider-navigation';
  s._codexNativeComposerProviderNavigationAt = now;
  s._codexNativeComposerProviderNavigationDeadlineAt = now + CODEX_NATIVE_PROVIDER_NAVIGATION_MAX_HOLD_MS;
  s._codexNativeComposerProviderNavigationMutationSeq = Number(s._terminalMutationSeq || 0);
  s._codexNativeComposerProviderNavigationAckAt = 0;
  s._codexNativeComposerProviderNavigationAckReason = '';
  s._codexNativeComposerProviderNavigationAckSeq = 0;
  s._codexNativeComposerProviderNavigationLastIgnoredOutput = null;
  if (s._codexNativeComposerCursorRepairTimer) {
    clearTimeout(s._codexNativeComposerCursorRepairTimer);
    s._codexNativeComposerCursorRepairTimer = null;
  }
  if (s._codexNativeComposerMaintenanceTimer) {
    clearTimeout(s._codexNativeComposerMaintenanceTimer);
    s._codexNativeComposerMaintenanceTimer = null;
  }
  if (s._codexNativeComposerProviderNavigationTimer) {
    clearTimeout(s._codexNativeComposerProviderNavigationTimer);
    s._codexNativeComposerProviderNavigationTimer = null;
  }
  _codexNativeComposerScheduleProviderNavigationTimer(s, CODEX_NATIVE_PROVIDER_NAVIGATION_SETTLE_MS);
  return true;
}

function _codexNativeComposerScheduleProviderNavigationTimer(s, delayMs) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (s._codexNativeComposerProviderNavigationTimer) {
    clearTimeout(s._codexNativeComposerProviderNavigationTimer);
    s._codexNativeComposerProviderNavigationTimer = null;
  }
  s._codexNativeComposerProviderNavigationTimer = setTimeout(() => {
    s._codexNativeComposerProviderNavigationTimer = null;
    if (!s || _clientAgentTypeForSession(s) !== 'codex') return;
    if (!_codexNativeComposerProviderNavigationActive(s)) return;
    const now = Date.now();
    const deadline = Number(s._codexNativeComposerProviderNavigationDeadlineAt || 0);
    const draft = String(_terminalInputDraftState(s)?.text || '');
    const acknowledged = Number(s._codexNativeComposerProviderNavigationAckAt || 0) > 0;
    if (!acknowledged &&
        now < deadline &&
        _terminalInputDraftHasNativeCommandTrigger(draft)) {
      _codexNativeComposerScheduleProviderNavigationTimer(s, CODEX_NATIVE_PROVIDER_NAVIGATION_RECHECK_MS);
      return;
    }
    _codexNativeComposerClearProviderNavigation(s, 'provider-navigation-settled');
    if (_codexNativeComposerDraftActive(s) && _activeTerminalHasFocus(s)) {
      _scheduleCodexNativeComposerMaintenance(s, 'provider-navigation-settled', 0);
    }
  }, Math.max(0, Number(delayMs || 0)));
  return true;
}

function _codexNativeComposerClearProviderNavigation(s, reason) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (!s._codexNativeComposerProviderNavigationActive) return false;
  s._codexNativeComposerProviderNavigationActive = false;
  s._codexNativeComposerProviderNavigationClearReason = reason || 'provider-navigation-cleared';
  s._codexNativeComposerProviderNavigationClearedAt = Date.now();
  s._codexNativeComposerProviderNavigationDeadlineAt = 0;
  if (s._codexNativeComposerProviderNavigationTimer) {
    clearTimeout(s._codexNativeComposerProviderNavigationTimer);
    s._codexNativeComposerProviderNavigationTimer = null;
  }
  return true;
}

function _codexNativeComposerOutputLooksLikeProviderNavigation(s, data) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return false;
  const text = _stripAnsiForActivity(data).replace(/\u00a0/g, ' ');
  if (!text.trim()) return false;
  // Tests and some Codex builds include explicit selection diagnostics; native
  // picker output must carry picker semantics, not just an echoed prompt row.
  if (/(?:SKILLS[\s\S]*(?:selected=|down=|up=)|ROW_ONLY_SELECTED:)/i.test(text)) return true;
  const lines = _codexNativeOutputLogicalLines(data);
  let optionRows = 0;
  let sawPickerChrome = /SKILLS/i.test(text) || /press\s+enter\s+to\s+insert/i.test(text);
  for (const line of lines) {
    if (_ctmCodexNativeSkillPickerHeaderLine(line) || _ctmCodexNativeSkillPickerHintLine(line)) {
      sawPickerChrome = true;
    }
    if (_ctmCodexNativeSkillOptionRow(line) || /\[(?:Skill|Plugin)\](?:\s|$)/i.test(line)) {
      optionRows += 1;
    }
  }
  if (optionRows > 0 && sawPickerChrome) return true;
  if (optionRows > 0 && (
      _codexNativeComposerProviderNavigationActive(s) ||
      _codexNativeComposerVisibleSkillPicker(s))) {
    return true;
  }
  return false;
}

function _codexNativeComposerOutputHasProviderNavigationDiagnostic(data) {
  return /(?:selected=|down=|up=|ROW_ONLY_SELECTED:)/i.test(
    _stripAnsiForActivity(data).replace(/\u00a0/g, ' ')
  );
}

function _codexNativeComposerAcknowledgeProviderNavigationOutput(s, data, reason) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (!_codexNativeComposerProviderNavigationActive(s)) return false;
  const seqAtNav = Number(s._codexNativeComposerProviderNavigationMutationSeq || 0);
  const currentSeq = Number(s._terminalMutationSeq || 0);
  const raw = String(data || '');
  if (!raw) return false;
  if (String(reason || '') === 'state-sync-frame-rendered' && currentSeq <= seqAtNav) {
    s._codexNativeComposerProviderNavigationLastIgnoredOutput = {
      at: Date.now(),
      reason: 'stale-state-sync-frame-before-provider-navigation-redraw',
      text: _stripAnsiForActivity(raw).replace(/\u00a0/g, ' ').slice(0, 400),
    };
    return false;
  }
  const navigationAgeMs = Date.now() - Number(s._codexNativeComposerProviderNavigationAt || 0);
  if (String(reason || '') === 'state-sync-frame-rendered' &&
      navigationAgeMs < CODEX_NATIVE_PROVIDER_NAVIGATION_STATE_SYNC_MIN_ACK_MS &&
      !_codexNativeComposerOutputHasProviderNavigationDiagnostic(raw)) {
    s._codexNativeComposerProviderNavigationLastIgnoredOutput = {
      at: Date.now(),
      reason: 'state-sync-frame-before-provider-navigation-min-ack-age',
      text: _stripAnsiForActivity(raw).replace(/\u00a0/g, ' ').slice(0, 400),
    };
    return false;
  }
  if (!_codexNativeComposerOutputLooksLikeProviderNavigation(s, raw)) {
    s._codexNativeComposerProviderNavigationLastIgnoredOutput = {
      at: Date.now(),
      reason: reason || 'provider-navigation-output',
      text: _stripAnsiForActivity(raw).replace(/\u00a0/g, ' ').slice(0, 400),
    };
    return false;
  }
  s._codexNativeComposerProviderNavigationAckAt = Date.now();
  s._codexNativeComposerProviderNavigationAckReason = reason || 'provider-navigation-output';
  s._codexNativeComposerProviderNavigationAckSeq = currentSeq || (seqAtNav + 1) || 1;
  const selectedNames = _codexNativeSkillLatestSelectedNamesFromOutput(raw);
  if (selectedNames.size) {
    s._codexNativeSkillSelectionNames = Array.from(selectedNames);
    s._codexNativeSkillSelectionNamesAt = Date.now();
  }
  if (_ctmCodexNativePendingCompletionActive(s)) {
    _terminalInputDraftPrimePendingCompletionFromCodexOutput(
      s,
      raw,
      reason || 'provider-navigation-output-completion'
    );
  }
  _codexNativeComposerScheduleProviderNavigationTimer(s, CODEX_NATIVE_PROVIDER_NAVIGATION_OUTPUT_QUIET_MS);
  _requestHelperTextareaAlign(s);
  return true;
}

function _codexNativeComposerProviderNavigationActive(s) {
  return !!(s &&
    _clientAgentTypeForSession(s) === 'codex' &&
    s._codexNativeComposerProviderNavigationActive &&
    _terminalInputDraftHasNativeCommandTrigger(_terminalInputDraftState(s)?.text || ''));
}

function _codexNativeComposerProviderNavigationSettling(s, now) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (_codexNativeComposerProviderNavigationActive(s)) return true;
  const current = Number(now || Date.now());
  const lastNavigationAt = Math.max(
    Number(s._codexNativeComposerProviderNavigationAt || 0),
    Number(s._codexNativeComposerProviderNavigationClearedAt || 0)
  );
  return !!(lastNavigationAt && current - lastNavigationAt < CODEX_NATIVE_PROVIDER_NAVIGATION_SETTLE_MS);
}

function _terminalInputDraftHasNativeCommandTrigger(text) {
  return /(?:^|\s)[$/][A-Za-z0-9_.:-]*/.test(String(text || ''));
}

function _terminalInputDraftLooksLikeImageReferencePaste(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  return /(?:file:\/\/\/|\/(?:Users|private|tmp|var|Volumes)\/|\/api\/images\/file\/|https?:\/\/[^\s"'<>[\]]+\/api\/images\/file\/)[^\s"'<>[\]]*\.(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?)(?:[?#][^\s"'<>[\]]*)?/i.test(value);
}

function _terminalInputDraftTrailingNativeToken(text) {
  const value = String(text || '');
  const match = value.match(/(^|\s)([$/][A-Za-z0-9_.:-]*)$/);
  if (!match) return null;
  const token = match[2] || '';
  if (token.length <= 1) return null;
  const tokenStart = value.length - token.length;
  return { before: value.slice(0, tokenStart), token };
}

function _terminalInputDraftLooksLikeNativeCompletion(current, visibleDraft) {
  const currentInfo = _terminalInputDraftTrailingNativeToken(current);
  if (!currentInfo) return false;
  const visible = String(visibleDraft || '');
  if (!visible.startsWith(currentInfo.before)) return false;
  const visibleRest = visible.slice(currentInfo.before.length);
  const visibleToken = (visibleRest.match(/^[$/][A-Za-z0-9_.:-]*/) || [''])[0];
  return !!(
    visibleToken &&
    visibleToken.length > currentInfo.token.length &&
    visibleToken.startsWith(currentInfo.token)
  );
}

function _terminalInputDraftCompleteFromVisibleCodexCompletion(current, visibleDraft, pendingSuffix) {
  const currentInfo = _terminalInputDraftTrailingNativeToken(current);
  if (!currentInfo) return String(visibleDraft || '');
  const visible = String(visibleDraft || '');
  if (!visible.startsWith(currentInfo.before)) return String(visibleDraft || '');
  const visibleRest = visible.slice(currentInfo.before.length);
  const visibleToken = (visibleRest.match(/^[$/][A-Za-z0-9_.:-]*/) || [''])[0];
  if (!visibleToken) return String(visibleDraft || '');
  return currentInfo.before + visibleToken + ' ' + String(pendingSuffix || '');
}
