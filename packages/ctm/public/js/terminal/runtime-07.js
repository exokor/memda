'use strict';

function _terminalInputDraftPrimePendingCompletionFromCodexOutput(s, data, reason) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (!_ctmCodexNativePendingCompletionActive(s)) return false;
  const pending = s._codexNativePendingCompletion || null;
  const token = String(pending?.token || '');
  const trigger = token[0] === '/' ? '/' : '$';
  const typedName = token.slice(1).toLowerCase();
  if (!typedName) return false;
  const st = _terminalInputDraftState(s);
  if (!st) return false;
  for (const line of _codexNativeOutputLogicalLines(data)) {
    if (_ctmCodexNativeSkillOptionRow(line)) continue;
    const marker = Math.max(String(line || '').lastIndexOf('›'), String(line || '').lastIndexOf('>'));
    if (marker < 0) continue;
    const prompt = String(line || '').slice(marker + 1).trimStart();
    if (_ctmCodexNativeDraftContainsPickerChrome(prompt) || /press\s+enter\s+to\s+insert|\[(?:Skill|Plugin)\]/i.test(prompt)) continue;
    const match = prompt.match(/^([$\/])([A-Za-z0-9_.:-]{1,80})(?=\s|$)/);
    if (!match || match[1] !== trigger) continue;
    const completedName = String(match[2] || '');
    if (completedName.length <= typedName.length) continue;
    if (!completedName.toLowerCase().startsWith(typedName)) continue;
    const candidates = Array.isArray(pending?.candidates) ? pending.candidates : [];
    if (candidates.length && !candidates.some((name) => String(name || '').toLowerCase() === completedName.toLowerCase())) {
      continue;
    }
    const completedToken = trigger + completedName;
    let completedPrompt = prompt;
    if (completedPrompt === completedToken) completedPrompt += ' ';
    else if (!completedPrompt.startsWith(completedToken + ' ')) completedPrompt = completedToken + ' ';
    const suffix = String(pending?.suffix || '');
    if (suffix && !completedPrompt.endsWith(suffix) && completedPrompt === completedToken + ' ') {
      completedPrompt += suffix;
    }
    st.text = String(pending.before || '') + completedPrompt;
    _ctmCodexNativeClearPendingCompletion(s, reason || 'provider-output-completion-reconciled');
    s._codexNativeCompletionPrimeUntil = 0;
    _ctmCodexMarkNativeDraftPrimedFromVisible(s, st.text, reason || 'provider-output-completion-reconciled');
    return true;
  }
  return false;
}

function _ctmCodexMarkNativeDraftPrimedFromVisible(s, visibleDraft, reason) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return;
  s._codexNativeDraftPrimedFromVisibleUntil = Date.now() + CODEX_NATIVE_VISIBLE_PROMPT_SUFFIX_SUPPRESS_MS;
  s._codexNativeDraftPrimedFromVisibleText = _ctmPromptDraftText(visibleDraft);
  s._codexNativeDraftPrimedFromVisibleReason = reason || 'visible-prompt';
}

function _terminalInputDraftVisibleCodexDollarPrompt(visibleDraft) {
  return /(?:^|\s)\$[A-Za-z0-9_.:-]*/.test(String(visibleDraft || ''));
}

function _terminalInputDraftVisibleCodexPrimeablePrompt(visibleDraft) {
  const value = String(visibleDraft || '');
  return _terminalInputDraftVisibleCodexDollarPrompt(value) ||
    /^\s*\/[A-Za-z0-9_.:-]*/.test(value);
}

function _terminalInputDraftVisibleCodexNativePrompt(s) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return '';
  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf || typeof buf.getLine !== 'function') return '';
  const cols = Math.max(1, Number(s.term.cols || 0));
  const rows = Math.max(1, Number(s.term.rows || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const first = viewportY;
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  const cursorAbs = Number(buf.baseY || 0) + Number(buf.cursorY || 0);
  const cursorX = Number(buf.cursorX || 0);
  const seenStarts = new Set();
  const readPrompt = (row) => {
    const group = _ctmCodexWrappedPromptGroupAt(s, row, first, last);
    if (!group || seenStarts.has(group.startRow)) return '';
    seenStarts.add(group.startRow);
    let draft = group.visibleDraft;
    if (!draft || !_terminalInputDraftHasNativeCommandTrigger(draft)) return '';
    if (_ctmCodexNativeDraftContainsPickerChrome(draft)) return '';
    const draftStart = group.draftStartCol;
    const cursorLinear = (cursorAbs - group.startRow) * cols + cursorX;
    if (cursorAbs < group.startRow || cursorLinear < draftStart) return '';
    const visibleEnd = draftStart + draft.length;
    const maxPromptRows = Math.max(1, Math.ceil((visibleEnd + 80) / cols));
    if (cursorAbs - group.startRow > maxPromptRows) return '';
    // Cursor geometry past the translated text is terminal presentation, not
    // authoritative input. Real trailing spaces are tracked from outbound
    // keyboard/paste bytes; importing blank cells here creates phantom gaps
    // that later typing or paste appears to land after.
    return draft;
  };
  const cursorRow = Math.max(first, Math.min(last, cursorAbs));
  for (let row = cursorRow; row >= first; row -= 1) {
    const draft = readPrompt(row);
    if (draft) return draft;
  }
  for (let row = last; row > cursorRow; row -= 1) {
    const draft = readPrompt(row);
    if (draft) return draft;
  }
  return '';
}


function _terminalInputDraftPrimeForCodexNativeComposer(s, opts) {
  opts = opts || {};
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return '';
  const st = _terminalInputDraftState(s);
  if (!st) return '';
  const current = String(st.text || '');
  if (s._codexNativeComposerForwardingInput && opts.allowDuringForward !== true) return current;
  if (!current && Date.now() < Number(s._codexNativeVisiblePromptPrimeBlockedUntil || 0)) return current;
  if (!current &&
      opts.allowEmptyPrime !== true &&
      s._codexNativeComposerSuppressVisiblePrimeAfterSubmit) {
    return current;
  }
  const now = Date.now();
  if (!opts.allowDuringBusy && _terminalViewportHasCodexBusyStatus(s)) return String(st.text || '');
  const nativeVisibleDraft = _terminalInputDraftVisibleCodexNativePrompt(s);
  const visibleDraft = nativeVisibleDraft;
  if (!visibleDraft || !_terminalInputDraftHasNativeCommandTrigger(visibleDraft)) return String(st.text || '');
  if (!_terminalInputDraftVisibleCodexPrimeablePrompt(visibleDraft)) return String(st.text || '');
  const visiblePrimeSource = 'visible';
  const recentPrimeInput = _codexNativeComposerRecentInput(s, now);
  const completionPrimeActive = Number(s._codexNativeCompletionPrimeUntil || 0) > now && recentPrimeInput;
  const visiblePrimeActive = Number(s._codexNativeVisiblePromptPrimeUntil || 0) > now && recentPrimeInput;
  const imageCompatibility = _ctmCodexPromptImageCompatibility(current, visibleDraft);
  const visibleHasImageToken = _ctmCodexPromptHasImageToken(visibleDraft);
  if (_ctmCodexNativePendingCompletionActive(s, now) &&
      current &&
      _terminalInputDraftLooksLikeNativeCompletion(current, visibleDraft)) {
    st.text = _terminalInputDraftCompleteFromVisibleCodexCompletion(
      current,
      visibleDraft,
      s._codexNativePendingCompletion?.suffix || ''
    );
    _ctmCodexNativeClearPendingCompletion(s, 'visible-completion-reconciled');
    s._codexNativeCompletionPrimeUntil = 0;
    _ctmCodexMarkNativeDraftPrimedFromVisible(s, st.text, 'pending-completion-' + visiblePrimeSource + '-prime');
  } else if (current && imageCompatibility.compatible && visibleHasImageToken) {
    const currentNorm = _ctmPromptDraftNorm(current);
    const visibleNorm = _ctmPromptDraftNorm(visibleDraft);
    const currentWithoutImages = _ctmCodexPromptWithoutImageTokens(current);
    const visibleWithoutImages = _ctmCodexPromptWithoutImageTokens(visibleDraft);
    if (_ctmCodexPromptHasImageToken(current) && (current.startsWith(visibleDraft) || currentNorm === visibleNorm)) {
      st.text = current;
    } else if (currentWithoutImages.startsWith(visibleWithoutImages)) {
      st.text = visibleDraft + currentWithoutImages.slice(visibleWithoutImages.length);
      _ctmCodexMarkNativeDraftPrimedFromVisible(s, visibleDraft, 'image-' + visiblePrimeSource + '-prime');
    } else {
      st.text = visibleDraft;
      _ctmCodexMarkNativeDraftPrimedFromVisible(s, visibleDraft, 'image-' + visiblePrimeSource + '-prime');
    }
  } else if (!current) {
    if (
      opts.allowEmptyPrime === true ||
      visiblePrimeActive ||
      completionPrimeActive ||
      _codexNativeComposerPredictedActive(s) ||
      visibleHasImageToken ||
      _terminalInputDraftVisibleCodexDollarPrompt(visibleDraft)
    ) {
      st.text = visibleDraft;
      _ctmCodexMarkNativeDraftPrimedFromVisible(s, visibleDraft, 'empty-' + visiblePrimeSource + '-prime');
    }
  } else if ((opts.allowNonNativePrime === true || visiblePrimeActive) && !_terminalInputDraftHasNativeCommandTrigger(current)) {
    st.text = visibleDraft.endsWith(current) ? visibleDraft : visibleDraft + current;
    _ctmCodexMarkNativeDraftPrimedFromVisible(s, visibleDraft, 'non-native-' + visiblePrimeSource + '-prime');
  } else if (completionPrimeActive && _terminalInputDraftLooksLikeNativeCompletion(current, visibleDraft)) {
    st.text = _terminalInputDraftCompleteFromVisibleCodexCompletion(
      current,
      visibleDraft,
      s._codexNativePendingCompletion?.suffix || ''
    );
    s._codexNativeCompletionPrimeUntil = 0;
    _ctmCodexMarkNativeDraftPrimedFromVisible(s, st.text, 'completion-' + visiblePrimeSource + '-prime');
  }
  return String(st.text || '');
}

function _codexNativeComposerShouldPrimeVisibleDraft(s, input) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return false;
  const data = String(input || '');
  if (data && (data.includes('\t') || _terminalInputIsPureCursorNavigation(data))) return false;
  if (!data) return _codexNativeComposerRecentInput(s) || _codexNativeComposerPredictedActive(s);
  if (!_codexComposerEditInputData(data)) return true;
  const current = String(_terminalInputDraftState(s)?.text || '');
  if (!current) {
    if (/^[/$]$/.test(data)) return false;
    if (!_codexComposerInputAddsPrintableDraftText(data)) return false;
  }
  return _codexNativeComposerRecentInput(s) ||
    _terminalInputDraftHasNativeCommandTrigger(current) ||
    _terminalInputDraftHasNativeCommandTrigger(data);
}

function _codexNativeComposerOwnsInput(s, data) {
  if (_clientAgentTypeForSession(s) !== 'codex') return false;
  const input = String(data || '');
  if (_terminalCodexInputEnhancementsEnabled() && _codexNativeComposerShouldPrimeVisibleDraft(s, input)) {
    if (window.CTM_CODEX_DRAFT_SCAN === false) _terminalInputDraftPrimeForCodexNativeComposer(s);
    else _scheduleCodexDraftScan(s, 'composer-owns-input-prime');
  }
  const current = String(_terminalInputDraftState(s)?.text || '');
  const preview = input ? _terminalInputDraftPreview(s, input) : current;
  return _terminalInputDraftHasNativeCommandTrigger(current) ||
    _terminalInputDraftHasNativeCommandTrigger(preview);
}

function _codexNativeComposerInputActive(s) {
  return _codexNativeComposerOwnsInput(s, '');
}

function _codexComposerEditInputData(data) {
  const input = String(data || '');
  if (!input) return false;
  if (input.includes('\r') || input.includes('\n') || input.includes('\x03') || input.includes('\x04')) return false;
  return _terminalInputHasDraftEdit(data);
}

function _codexComposerInputMutatesDraftText(data) {
  const input = String(data || '');
  if (!input) return false;
  if (input.includes('\r') || input.includes('\n') || input.includes('\x03') || input.includes('\x04')) return false;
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
    if (ch === '\x7f' || ch === '\b' || ch === '\x17' || ch === '\x15') return true;
    if (ch === '\t') {
      i += 1;
      continue;
    }
    if (ch >= ' ' && ch !== '\x7f') return true;
    i += 1;
  }
  return false;
}

function _codexComposerInputRemovesDraftText(data) {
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
    if (ch === '\x7f' || ch === '\b' || ch === '\x17' || ch === '\x15') return true;
    i += 1;
  }
  return false;
}

function _codexComposerBulkInputData(data) {
  const raw = String(data || '');
  if (raw.length < 64) return false;
  if (raw.includes('\r') || raw.includes('\n') || raw.includes('\x03') || raw.includes('\x04')) return false;
  let printable = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\x1b') {
      const seq = raw.slice(i).match(/^\x1b\[[0-9;?]*[~A-Za-z]/);
      if (seq) {
        i += seq[0].length - 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch >= ' ' && ch !== '\x7f') printable += 1;
    if (printable >= 64) return true;
  }
  return false;
}

function _codexComposerBracketedPastePayload(s, data) {
  const raw = String(data || '');
  if (!raw || raw.includes('\x1b[200~') || raw.includes('\x1b[201~')) return raw;
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return raw;
  if (!s.term?.modes?.bracketedPasteMode) return raw;
  return `\x1b[200~${raw}\x1b[201~`;
}

function _codexComposerInputActive(s) {
  if (!(s && s.term && _clientAgentTypeForSession(s) === 'codex')) return false;
  if (window.CTM_CODEX_DRAFT_SCAN === false &&
      !_terminalInputDraftHasContent(s) && _terminalCodexInputEnhancementsEnabled()) {
    _terminalInputDraftPrimeForCodexNativeComposer(s);
  }
  return !!(_terminalInputDraftHasContent(s) ||
    _codexNativeComposerInputActive(s) ||
    _codexNativeComposerPredictedActive(s) ||
    _codexNativeComposerEditingActive(s));
}

function _terminalInputDraftObserve(id, data) {
  const s = state.sessions.get(id);
  const st = _terminalInputDraftState(s);
  if (!st) return;
  const text = String(data || '');
  if (!text) return;
  // Stamp the last keystroke time BEFORE any draft mutation so the reconcile guard
  // (_terminalRecentUserInputActive) survives a newline that clears the draft below.
  if (s) s._lastTerminalInputAt = Date.now();
  if (s && _clientAgentTypeForSession(s) === 'codex' && _terminalInputIsPureCursorNavigation(text)) {
    if (_terminalInputDraftHasNativeCommandTrigger(st.text)) {
      _codexNativeComposerNoteProviderNavigation(s, 'input-observe-provider-navigation');
    }
    return;
  }
  if (s && _clientAgentTypeForSession(s) === 'codex' && _terminalInputHasDraftEdit(text)) {
    s._codexNativeDraftClearedViewportHoldUntil = Date.now() + CODEX_NATIVE_DRAFT_CLEARED_VIEWPORT_HOLD_MS;
    _codexNativeComposerClearProviderNavigation(s, 'draft-edit');
  }
  if (s && _clientAgentTypeForSession(s) === 'codex' && text.includes('\t') && (
      _terminalInputDraftHasNativeCommandTrigger(st.text) ||
      _terminalInputDraftHasNativeCommandTrigger(_terminalInputDraftVisibleCodexNativePrompt(s))
    )) {
    s._codexNativeCompletionPrimeUntil = Date.now() + 3000;
  }
  const codexRemovesDraft = !!(s && _clientAgentTypeForSession(s) === 'codex' && _codexComposerInputRemovesDraftText(text));
  st.text = _terminalInputDraftApplyCodexNativeBytes(s, st.text, text);
  if (codexRemovesDraft && s) {
    s._codexNativeDraftClearedViewportHoldUntil = Date.now() + CODEX_NATIVE_DRAFT_CLEARED_VIEWPORT_HOLD_MS;
  }
  if (codexRemovesDraft && !st.text && s) {
    _cancelTerminalPaintNudge(s, 'codex-draft-cleared-by-destructive-input');
    s._terminalPaintNudgeAppliedReason = '';
    s._codexNativeVisiblePromptPrimeBlockedUntil = Date.now() + 650;
    _codexNativeComposerCancelSemanticPreview(s, 'draft-cleared-by-destructive-input');
  }
  if (s && _terminalInputEndsDraft(text)) {
    s._terminalInputEditingUntil = 0;
  } else if (s && _terminalInputHasDraftEdit(text)) {
    s._terminalInputEditingUntil = st.text
      ? Date.now() + TERMINAL_ACTIVE_INPUT_HOLD_MS
      : 0;
  }
  if (_codexInputEndsComposer(text) && s) {
    s._codexNativeDraftClearedViewportHoldUntil = 0;
    _clearCodexNativeComposerState(s, 'input-observe-ended-composer');
  }
  if (s && _clientAgentTypeForSession(s) === 'codex' && _terminalInputDraftHasNativeCommandTrigger(st.text)) {
    s._codexNativeVisiblePromptPrimeUntil = Date.now() + CODEX_NATIVE_VISIBLE_PROMPT_PRIME_MS;
  }
  _sendLifecycleDraftPresence(id, !!st.text, { immediate: !st.text });
}

function _handleCodexCtrlC(id, data) {
  if (String(data || '').indexOf('\x03') < 0) return true;
  const session = state.sessions.get(id);
  if (_clientAgentTypeForSession(session) !== 'codex') return true;
  if (_terminalInputDraftHasContent(session)) return true;
  const label = session?.meta?.label || id.slice(0, 8);
  if (confirm(`Close Codex session "${label}"?\n\nThe input line is empty. Ctrl+C will close this session and its tab.`)) {
    killSession(id, { skipConfirm: true });
  }
  return false;
}

function _stripAnsiForActivity(data) {
  const raw = String(data || '');
  // Three unbounded
  // global regexes per output frame — cap the tail exactly like the sibling
  // statusStripped() path (~:16467) before running them.
  const bounded = raw.length > 16 * 1024 ? raw.slice(-16 * 1024) : raw;
  return bounded
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '');
}

function _stripAnsiForStatusLines(data) {
  return String(data || '')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function _normalizeCodexStatusLineText(text) {
  return String(text || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s•◦·∙●○]+\s*/, '');
}

function _isGarbledCodexBusyStatusLine(line) {
  if (!/^working\b/i.test(line)) return false;
  if (_CODEX_BUSY_GARBLE_PROSE_RE.test(line)) return false;
  return _CODEX_BUSY_GARBLE_SIGNAL_RE.test(line.slice(_CODEX_BUSY_WORD.length));
}

function _isCodexBusyStatusLineText(text) {
  const line = _normalizeCodexStatusLineText(text);
  if (!line || line.length > 240) return false;
  return _CODEX_BUSY_STATUS_LINE_RE.test(line) ||
    _CODEX_BUSY_COMPACT_STATUS_LINE_RE.test(line) ||
    _isGarbledCodexBusyStatusLine(line);
}

function _inputMayResolveWaiting(data, session) {
  const text = String(data || '');
  if (!text) return false;
  if (text.indexOf('\r') >= 0 || text.indexOf('\n') >= 0) return true;
  if (text.indexOf('\x03') >= 0 || text.indexOf('\x04') >= 0) return true;
  const reason = session?._waitingReason || '';
  if (reason === 'approval' || reason === 'choice') {
    return /^[\s]*[12yYnN\u001b][\s]*$/.test(text);
  }
  return false;
}

function _normalizeCodexPromptBackground(session, data) {
  if (_clientAgentTypeForSession(session) !== 'codex') return data;
  const text = String(data || '');
  if (text.indexOf('\x1b[') < 0 || text.indexOf('48;5;23') < 0) return data;
  // This normalizer is only for Codex prompt-line backgrounds. Native Codex
  // skill pickers also use palette backgrounds in this range for the active
  // selection row; stripping them makes Up/Down look stuck even though the PTY
  // receives the navigation bytes.
  if (_codexNativeComposerProviderNavigationActive(session) ||
      _codexNativeComposerVisibleSkillPicker(session) ||
      _codexNativeComposerOutputLooksLikeProviderNavigation(session, text)) {
    return data;
  }
  return text.replace(/\x1b\[([0-9;]*)m/g, (seq, rawParams) => {
    const params = rawParams === '' ? ['0'] : rawParams.split(';');
    const hasMutedPromptBg = params.some((value, i) => (
      value === '48' && params[i + 1] === '5' && _CODEX_MUTED_PROMPT_BG.has(params[i + 2])
    ));
    if (!hasMutedPromptBg) return seq;
    const next = [];
    for (let i = 0; i < params.length; i++) {
      if (params[i] === '48' && params[i + 1] === '5' && _CODEX_MUTED_PROMPT_BG.has(params[i + 2])) {
        i += 2;
        continue;
      }
      next.push(params[i]);
    }
    return next.length ? `\x1b[${next.join(';')}m` : '';
  });
}

function _codexNativeSkillLineHasSelectionBg(line) {
  if (!line || typeof line.getCell !== 'function') return false;
  const text = line.translateToString ? line.translateToString(true) : '';
  const firstNonSpace = String(text || '').search(/\S/);
  const start = Math.max(0, firstNonSpace < 0 ? 0 : firstNonSpace);
  const limit = Math.max(start + 1, Math.min(String(text || '').length || start + 1, start + 16));
  for (let col = start; col < limit; col += 1) {
    const cell = line.getCell(col);
    const bg = cell && typeof cell.getBgColor === 'function' ? Number(cell.getBgColor()) : NaN;
    if (bg === 237 || bg === 238) return true;
  }
  return false;
}

function _codexNativeSkillSelectedNamesFromOutput(data) {
  const names = new Set();
  for (const line of _codexNativeOutputLogicalLines(data)) {
    if (!_ctmCodexNativeSkillSelectionRow(line)) continue;
    const name = _ctmCodexNativeSkillNameFromOptionRow(line);
    if (name) names.add(name);
  }
  for (const rawLine of _codexNativeOutputRawLogicalLines(data)) {
    if (!_codexNativeSkillRawLineHasSelectionBg(rawLine)) continue;
    const plainLine = _stripAnsiForActivity(rawLine).replace(/\u00a0/g, ' ').trim();
    const name = _ctmCodexNativeSkillNameFromOptionRow(plainLine);
    if (name) names.add(name);
  }
  const text = _stripAnsiForActivity(data).replace(/\u00a0/g, ' ');
  const selectedRe = />\s*[$/]?([A-Za-z0-9_.:-]{1,80})(?=\s+[\s\S]{0,240}?\[(?:Skill|Plugin)\](?:\s|$))/gi;
  let match;
  while ((match = selectedRe.exec(text))) {
    const name = _terminalSkillSafeName(match[1] || '');
    if (name) names.add(name);
  }
  return names;
}

function _codexNativeSkillLatestSelectedNamesFromOutput(data) {
  const raw = String(data || '');
  const latest = new Set();
  let latestStatusName = '';
  const plain = _stripAnsiForActivity(raw).replace(/\u00a0/g, ' ');
  const statusRe = /(?:ROW_ONLY_SELECTED:|selected=)\s*([A-Za-z0-9_.:-]{1,80})/gi;
  let statusMatch;
  while ((statusMatch = statusRe.exec(plain))) {
    const name = _terminalSkillSafeName(statusMatch[1] || '');
    if (name && name.toLowerCase() !== 'none') latestStatusName = name;
  }
  if (latestStatusName) {
    latest.add(latestStatusName);
    return latest;
  }

  let latestLineName = '';
  for (const line of _codexNativeOutputLogicalLines(raw)) {
    if (!_ctmCodexNativeSkillSelectionRow(line)) continue;
    const name = _ctmCodexNativeSkillNameFromOptionRow(line);
    if (name) latestLineName = name;
  }
  for (const rawLine of _codexNativeOutputRawLogicalLines(raw)) {
    if (!_codexNativeSkillRawLineHasSelectionBg(rawLine)) continue;
    const plainLine = _stripAnsiForActivity(rawLine).replace(/\u00a0/g, ' ').trim();
    const name = _ctmCodexNativeSkillNameFromOptionRow(plainLine);
    if (name) latestLineName = name;
  }
  if (latestLineName) latest.add(latestLineName);
  return latest.size ? latest : _codexNativeSkillSelectedNamesFromOutput(raw);
}

function _codexNativeSkillPickerSelectionCarryPrefix(session, data) {
  if (!session || !session.term || _clientAgentTypeForSession(session) !== 'codex') return '';
  const selectedNames = _codexNativeSkillLatestSelectedNamesFromOutput(data);
  if (!selectedNames.size) return '';
  session._codexNativeSkillSelectionCarryLast = {
    at: Date.now(),
    phase: 'selected-names',
    selectedNames: Array.from(selectedNames),
  };
  if (!(
      _codexNativeComposerProviderNavigationActive(session) ||
      _codexNativeComposerVisibleSkillPicker(session) ||
      _codexNativeComposerOutputLooksLikeProviderNavigation(session, data))) {
    session._codexNativeSkillSelectionCarryLast.phase = 'not-provider-navigation';
    return '';
  }
  const buf = session.term.buffer && session.term.buffer.active;
  if (!buf || typeof buf.getLine !== 'function') return '';
  const rows = Math.max(1, Number(session.term.rows || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const first = viewportY;
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  let prefix = '';
  const previousSelectedNames = new Set(Array.isArray(session._codexNativeSkillSelectionNames)
    ? session._codexNativeSkillSelectionNames
    : []);
  for (let abs = first; abs <= last; abs += 1) {
    const line = buf.getLine(abs);
    const text = line ? line.translateToString(true).replace(/\s+$/g, '') : '';
    if (!_ctmCodexNativeSkillOptionRow(text)) continue;
    const name = _ctmCodexNativeSkillNameFromOptionRow(text);
    if (!name || selectedNames.has(name)) continue;
    if (!previousSelectedNames.has(name) && !_codexNativeSkillLineHasSelectionBg(line)) continue;
    const screenRow = Math.max(1, Math.min(rows, abs - viewportY + 1));
    prefix += `\x1b[${screenRow};1H\x1b[0m\x1b[2K${text}`;
  }
  session._codexNativeSkillSelectionCarryLast.phase = 'prefix-built';
  session._codexNativeSkillSelectionCarryLast.previousSelectedNames = Array.from(previousSelectedNames);
  session._codexNativeSkillSelectionCarryLast.prefixRows = (prefix.match(/\x1b\[/g) || []).length ? prefix.split('\x1b[').length - 1 : 0;
  return prefix;
}

function _isClaudeRedraw(data) {
  const s = String(data || '');
  return (
    /\x1b\[[0-9]+A/.test(s) && /\x1b\[[0-9;?]*J/.test(s)
  ) || (
    /\x1b\[[0-9]+;[0-9]+H/.test(s) && /\x1b\[[0-9;?]*[KJ]/.test(s)
  ) || /\x1b\[\?2026h/.test(s);
}

function _isClaudeCursorAddressedFrame(data) {
  const s = String(data || '');
  return (
    /\x1b\[[0-9]+A/.test(s) && /\x1b\[[0-9;?]*J/.test(s)
  ) || (
    /\x1b\[[0-9]+;[0-9]+H/.test(s) && /\x1b\[[0-9;?]*[KJ]/.test(s)
  );
}

function _isClaudeHorizontalComposerPaint(data) {
  const raw = String(data || '');
  if (!/\x1b\[[0-9]+G/.test(raw)) return false;
  const lines = _claudePrintableLines(raw);
  return lines.some(line => _CLAUDE_PROMPT_LINE_RE.test(line))
    && lines.some(line => _CLAUDE_IDLE_FOOTER_LINE_RE.test(line));
}

function _claudePrintableLines(data) {
  return String(data || '')
    .replace(/\x1b\[[0-9]+;[0-9]+[Hf]/g, '\n')
    .replace(/\x1b\[[0-9]+[ABCD]/g, '\n')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\u00a0/g, ' ')
    .split(/\n+/)
    .map(line => line.trim())
    .filter(Boolean);
}

function _isClaudePassivePromptLine(line) {
  const text = String(line || '').trim();
  if (!text) return true;
  return _CLAUDE_PROMPT_LINE_RE.test(text) ||
    _CLAUDE_IDLE_FOOTER_LINE_RE.test(text) ||
    _CLAUDE_WORKED_LINE_RE.test(text) ||
    _CLAUDE_STATUS_FRAGMENT_RE.test(text) ||
    _CLAUDE_PASSIVE_BORDER_LINE_RE.test(text);
}

function _isClientClaudeIdlePromptRedraw(session, data) {
  if (_clientAgentTypeForSession(session) !== 'claude') return false;
  if (!_isClaudeRedraw(data)) return false;
  const lines = _claudePrintableLines(data);
  if (!lines.length) return false;
  const hasPrompt = lines.some(line => _CLAUDE_PROMPT_LINE_RE.test(line));
  const hasFooter = lines.some(line => _CLAUDE_IDLE_FOOTER_LINE_RE.test(line));
  if (!hasPrompt || !hasFooter) return false;
  return lines.every(_isClaudePassivePromptLine);
}

// Records WHEN the user last
// sent a mouse report vs anything else, (bookkeeping only; its reader was deleted with the client status derivation). Called by
// runtime-10.js _forwardTerminalInput with the actual transport result: a rejected or held send
// never happened, so it moves neither clock. An input with no kind counts as non-mouse.
function _noteClientInputRecency(session, kind, accepted, nowMs) {
  if (!session || !accepted) return;
  if (kind === 'mouse') session._lastMouseInputAt = nowMs;
  else session._lastNonMouseInputAt = nowMs;
}

function _isClientClaudeStatusOnlyOutput(session, data) {
  if (_clientAgentTypeForSession(session) !== 'claude') return false;
  if (_isClientClaudeIdlePromptRedraw(session, data)) return true;
  const stripped = _stripAnsiForActivity(data).trim();
  return (
    stripped.length <= 160 &&
    _CLAUDE_STATUS_FRAGMENT_RE.test(stripped) &&
    _isClaudeRedraw(data)
  );
}

function _isClaudeInteractiveTuiFrame(session, data) {
  if (_clientAgentTypeForSession(session) !== 'claude') return false;
  const raw = String(data || '');
  if (!raw) return false;
  if (_isClaudeRedraw(raw)) return true;
  const hasCursorOrErase = raw.includes('\x1b[?2026') || /\x1b\[[0-9;?]*[HJfK]/.test(raw);
  const text = _stripAnsiForActivity(raw).replace(/\u00a0/g, ' ');
  if (!text.trim()) return false;
  const hasToolChrome = /(?:^|\s)(?:[●○✻✳✢✶◐◓◑◒]\s*)?(?:Bash|Read|Edit|Write|Grep|Glob|LS|TodoWrite|Task)\s*\(/i.test(text) ||
    /\bReading\s+\d+\s+files?\b/i.test(text);
  const hasLiveCue = /Waiting(?:…|\.{1,})|ctrl\+o\s+to\s+expand|esc\s+to\s+interrupt|Do you want|MCP dialog|Press enter|Use \/config/i.test(text);
  return hasCursorOrErase || (hasToolChrome && (hasLiveCue || text.length > 240));
}

function _isClaudeResumeReadyFrame(session, data) {
  return _clientAgentTypeForSession(session) === 'claude'
    && (_isClaudeCursorAddressedFrame(data) || _isClaudeHorizontalComposerPaint(data));
}

function _markClaudeTuiFrame(session, data, reason) {
  if (!_isClaudeInteractiveTuiFrame(session, data)) return false;
  const now = Date.now();
  // Only raw provider output can establish the client-local fast-ready edge. A state-sync or
  // restored snapshot is serialized into cursor-addressed ANSI by CTM itself, so even a plain
  // startup warning becomes frame-shaped there; treating that projection as provider evidence
  // unlocks input before Claude has painted its TUI.
  if (reason === 'output' && _isClaudeResumeReadyFrame(session, data)) {
    session._claudeTuiReadyFrameAt = now;
  }
  const text = _stripAnsiForActivity(data).replace(/\u00a0/g, ' ');
  const waitingLikeFrame = /Waiting(?:…|\.{1,})|Do you want|Press enter|Use \/config/i.test(text);
  const holdMs = waitingLikeFrame ? CLAUDE_TUI_WAITING_FRAME_HOLD_MS : CLAUDE_TUI_FRAME_HOLD_MS;
  // Repaint frames refresh this hold, so a TUI that keeps repainting (a status ticker, keystroke echo) after its
  // turn ended would pin the grid -- and the owed narrow -- forever. Once the hold has run unbroken past
  // CLAUDE_TUI_IDLE_FRAME_HOLD_CAP_MS with no turn in progress, stop extending it and let it lapse.
  // An episode is a run of frames with no gap as long as one hold between them (a lapse the cap itself caused is not a gap).
  if (now - Number(session._claudeTuiFrameAt || 0) >= CLAUDE_TUI_FRAME_HOLD_MS) session._claudeTuiFrameHoldSince = now;
  session._claudeTuiFrameAt = now;
  if (!session._working && !waitingLikeFrame
      && now - Number(session._claudeTuiFrameHoldSince || now) >= CLAUDE_TUI_IDLE_FRAME_HOLD_CAP_MS) return true;
  session._claudeTuiFrameHoldUntil = Math.max(Number(session._claudeTuiFrameHoldUntil || 0), now + holdMs);
  session._claudeTuiFrameReason = reason || 'output';
  return true;
}

function _claudeVisibleViewportResizeHoldActive(session) {
  if (!session || !session.term || session._exited || _clientAgentTypeForSession(session) !== 'claude') return false;
  const buf = session.term.buffer && session.term.buffer.active;
  if (!buf) return false;
  const viewportY = Math.max(0, Number(buf.viewportY || 0));
  const rows = Math.max(1, Number(session.term.rows || 0));
  const lines = [];
  for (let i = 0; i < rows && i < 120; i += 1) {
    const line = buf.getLine(viewportY + i);
    if (line) lines.push(line.translateToString(true));
  }
  const text = lines.join('\n').replace(/\u00a0/g, ' ');
  if (!text.trim()) return false;
  const hasToolChrome = /(?:^|\s)(?:[●○✻✳✢✶◐◓◑◒]\s*)?(?:Bash|Read|Edit|Write|Grep|Glob|LS|TodoWrite|Task)\s*\(/i.test(text) ||
    /\bReading\s+\d+\s+files?\b/i.test(text);
  const hasLiveCue = /Waiting(?:…|\.{1,})|Do you want|Press enter|Use \/config|MCP dialog|ctrl\+o\s+to\s+expand|esc\s+to\s+interrupt/i.test(text);
  if (!hasToolChrome || !hasLiveCue) return false;
  const now = Date.now();
  session._claudeTuiFrameHoldUntil = Math.max(Number(session._claudeTuiFrameHoldUntil || 0), now + CLAUDE_TUI_WAITING_FRAME_HOLD_MS);
  session._claudeTuiFrameReason = 'visible-viewport';
  return true;
}

function _claudeTuiResizeHoldActive(session) {
  if (!session || _clientAgentTypeForSession(session) !== 'claude') return false;
  if (Date.now() < Number(session._claudeTuiFrameHoldUntil || 0)) return true;
  if (_claudeVisibleViewportResizeHoldActive(session)) return true;
  return !!(session._waitingForInput && (session._waitingReason === 'approval' || session._waitingReason === 'choice'));
}

function _scheduleClaudeDeferredFit(session, sessionId, opts, reason) {
  if (!session || !sessionId) return false;
  // The hold defers a fit: if that fit is a narrow, the debt starts NOW (not when the hold lapses), so the idle bound
  // measured from the end of the turn is not pushed out by the repaint-frame hold itself.
  _noteTerminalFitOwed(session, sessionId, 'stream-deferred', null);
  clearTimeout(session._claudeDeferredFitTimer);
  session._claudeDeferredFitTimer = setTimeout(() => {
    session._claudeDeferredFitTimer = null;
    if (!session.term || !session.fitAddon) return;
    if (state.activeTab !== sessionId && !isSessionVisibleInSplit(sessionId)) return;
    if (_claudeTuiResizeHoldActive(session)) {
      _scheduleClaudeDeferredFit(session, sessionId, opts, reason);
      return;
    }
    _fitTerminalPreservingViewport(session, sessionId, opts || {});
  }, CLAUDE_TUI_DEFERRED_FIT_RETRY_MS);
  session._claudeDeferredFitReason = reason || 'claude-tui-frame';
  return true;
}

function _postResizeReflowPlan(sess) {
  if (_clientAgentTypeForSession(sess) === 'claude') {
    const now = Date.now();
    // Persistence + shared cooldown: the destructive redraw needs the garble to
    // survive two sightings (see _confirmClaudePersistentViewportGarble) and shares
    // _claudeStaleWidthRecoveryAt with the stale-width recovery so the two paths
    // can't double-fire SIGWINCHes back to back.
    const cooldownActive = sess._claudeStaleWidthRecoveryAt
      && now - sess._claudeStaleWidthRecoveryAt < CLAUDE_STALE_WIDTH_RECOVERY_COOLDOWN_MS;
    const redraw = !cooldownActive && _confirmClaudePersistentViewportGarble(sess, now);
    if (redraw) sess._claudeStaleWidthRecoveryAt = now;
    return { redraw };
  }
  return { redraw: false };
}

function _claudeSnapshotRequiresExactCols(session, data) {
  if (_clientAgentTypeForSession(session) !== 'claude') return false;
  const raw = String(data || '');
  if (!raw) return false;
  const hasCursorOrErase = raw.includes('\x1b[?2026') || /\x1b\[[0-9;?]*[HJfK]/.test(raw);
  const text = _stripAnsiForActivity(raw).replace(/\u00a0/g, ' ');
  const hasPromptOrFooter = /[❯›]\s/.test(text) ||
    /\? for shortcuts|esc to interrupt|ctrl\+o to expand/i.test(text);
  const hasClaudeTurnChrome = /Reading \d+ files?/i.test(text) || /[─━═]{20,}/.test(text);
  return (hasPromptOrFooter && hasClaudeTurnChrome) || (hasCursorOrErase && (hasPromptOrFooter || hasClaudeTurnChrome));
}

function _clientOutputDerivations(data) {
  const raw = String(data || '');
  let activityReady = false;
  let activityValue = '';
  let statusReady = false;
  let statusValue = '';
  let printableReady = false;
  let printableValue = null;
  return {
    raw,
    activityStripped() {
      if (!activityReady) {
        activityValue = _stripAnsiForActivity(raw);
        activityReady = true;
      }
      return activityValue;
    },
    statusStripped() {
      if (!statusReady) {
        if (window.CTM_STATUS_STRIP_BUDGET !== false && !raw.includes('\x1b[2K')) {
          statusValue = '';
        } else {
          // Status detection is synchronous; cap its regex input to one small
          // tail slice instead of pretending an unused timer can preempt it.
          const bounded = raw.length > 16 * 1024 ? raw.slice(-16 * 1024) : raw;
          statusValue = _stripAnsiForStatusLines(bounded);
        }
        statusReady = true;
      }
      return statusValue;
    },
    codexPrintableLines() {
      if (!printableReady) {
        printableValue = _codexPrintableLines(raw);
        printableReady = true;
      }
      return printableValue;
    },
  };
}

function _clientOutputMatchingDerivations(data, derivations) {
  if (!_streamChromeCoalesceEnabled() || !derivations) return null;
  return derivations.raw === String(data || '') ? derivations : null;
}

function _clientOutputActivityStripped(data, derivations) {
  const shared = _clientOutputMatchingDerivations(data, derivations);
  return shared ? shared.activityStripped() : _stripAnsiForActivity(data);
}

function _clientOutputCodexPrintableLines(data, derivations) {
  const shared = _clientOutputMatchingDerivations(data, derivations);
  return shared ? shared.codexPrintableLines() : _codexPrintableLines(data);
}

function _shouldSkipClientCodexStatusSurfaceRefresh(s, id, activeId, visibleInSplit) {
  if (!_streamChromeCoalesceEnabled()) return false;
  if (_clientAgentTypeForSession(s) !== 'codex') return false;
  if (id === activeId || visibleInSplit) return false;
  return !(s && s.term && s.container);
}

function _isCodexRedraw(data) {
  const s = String(data || '');
  return (
    /\x1b\[[0-9]+;[0-9]+H/.test(s) &&
    /\x1b\[[0-9;?]*K/.test(s)
  ) || /\x1b\[\?2026h/.test(s);
}

function _isClientCodexStatusOnlyOutput(session, data, derivations) {
  if (_clientAgentTypeForSession(session) !== 'codex') return false;
  if (_isClientCodexIdlePromptRedraw(session, data, derivations) ||
      _isClientCodexPassiveDiagnosticOutput(session, data, derivations)) return true;
  const stripped = _clientOutputActivityStripped(data, derivations).trim();
  return (
    stripped.length <= 160 &&
    (_CODEX_STATUS_FRAGMENT_RE.test(stripped) || _CODEX_BUSY_STATUS_LINE_RE.test(stripped)) &&
    _isCodexRedraw(data)
  );
}

function _codexPrintableLines(data) {
  return String(data || '')
    .replace(/\x1b\[[0-9]+;[0-9]+[Hf]/g, '\n')
    .replace(/\x1b\[[0-9]+[ABCD]/g, '\n')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\u00a0/g, ' ')
    .split(/\n+/)
    .map(line => line.trim())
    .filter(Boolean);
}

function _isClientCodexPassiveDiagnosticOutput(session, data, derivations) {
  if (_clientAgentTypeForSession(session) !== 'codex') return false;
  const lines = _clientOutputCodexPrintableLines(data, derivations);
  return !!(lines.length && lines.every(line => (
    _CODEX_SKILL_WARNING_RE.test(line) ||
    _CODEX_SKILL_DESCRIPTION_RE.test(line)
  )));
}

function _isClientCodexIdlePromptRedraw(session, data, derivations) {
  if (_clientAgentTypeForSession(session) !== 'codex') return false;
  if (!_isCodexRedraw(data)) return false;
  const stripped = _clientOutputActivityStripped(data, derivations)
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ');
  const compact = stripped.replace(/\s+/g, ' ').trim();
  if (!compact) return false;
  const hasPrompt = /(?:^|\s)(?:›|❯|>)[ ]*\S/.test(compact) || /^user\s*[:>]\s+\S/i.test(compact);
  if (!hasPrompt) return false;
  const lines = stripped.split(/\n+/).map(line => line.trim()).filter(Boolean);
  const hasFooter = lines.some(line => _isCodexStatusFooterLine(line)) ||
    /\b(?:gpt-[\w.-]+|claude|sonnet|opus|haiku|deepseek|gemini|qwen|llama|mistral|kimi|moonshot)\b/i.test(compact) &&
      /(?:\b(?:x?high|medium|low|fast)\b|\s[-·]\s|[~/])/.test(compact);
  if (!hasFooter) return false;
  // The busy LINE is the channel (the loose 3-letter fragment matcher is deleted): a busy status row means not idle.
  return !_clientOutputCodexPrintableLines(data, derivations).some(line => _isCodexBusyStatusLineText(line));
}

function _isClientActiveOutput(session, data, derivations) {
  const stripped = _clientOutputActivityStripped(data, derivations).trim();
  if (stripped.length <= 2) return false;

  const agentType = _clientAgentTypeForSession(session);
  if (agentType === 'claude' && _isClientClaudeStatusOnlyOutput(session, data)) {
    return false;
  }
  if (agentType === 'codex' &&
      (_isClientCodexIdlePromptRedraw(session, data, derivations) ||
       _isClientCodexPassiveDiagnosticOutput(session, data, derivations))) {
    return false;
  }
  if (agentType === 'codex' &&
      stripped.length <= 160 &&
      (_CODEX_STATUS_FRAGMENT_RE.test(stripped) || _CODEX_BUSY_STATUS_LINE_RE.test(stripped)) &&
      _isCodexRedraw(data)) {
    return _clientOutputCodexPrintableLines(data, derivations).some(line => _isCodexBusyStatusLineText(line)); // row structure kept: a split status region repaint
  }
  if (agentType === 'gemini' &&
      stripped.length <= 100 &&
      _GEMINI_STATUS_FRAGMENT_RE.test(stripped) &&
      _isGeminiRedraw(data)) {
    return false;
  }
  if (agentType === 'opencode') {
    const lines = _openCodePrintableLines(data);
    if (lines.length && lines.every(line => _isOpenCodePassiveLine(line) && !_isOpenCodeBusyLine(line))) {
      return false;
    }
  }
  if (agentType === 'cursor') {
    const lines = _cursorPrintableLines(data);
    if (lines.length && lines.every(line => _isCursorPassiveLine(line) && !_isCursorBusyLine(line))) {
      return false;
    }
  }
  return true;
}

function _ctmCodexPromptCanonicalSpaces(value) {
  return _ctmPromptDraftText(value).replace(/\s+/g, ' ').trim();
}

function _ctmCodexPromptHasImageToken(value) {
  const text = _ctmPromptDraftText(value);
  return /\[Image #\d+(?::[^\]]*)?\]/i.test(text) || /\[Attached images?:[^\]]*\]/i.test(text);
}

function _ctmCodexPromptWithoutImageTokens(value) {
  return _ctmCodexPromptCanonicalSpaces(
    _ctmPromptDraftText(value)
      .replace(/\s*\[Image #\d+(?::[^\]]*)?\]\s*/gi, ' ')
      .replace(/\s*\[Attached images?:[^\]]*\]\s*/gi, ' ')
  );
}

function _ctmCodexPromptCanonicalImageTokens(value) {
  return _ctmCodexPromptCanonicalSpaces(
    _ctmPromptDraftText(value)
      .replace(/\[Image #\d+(?::[^\]]*)?\]/gi, '[Image]')
      .replace(/\[Attached images?:[^\]]*\]/gi, '[Image]')
  );
}

function _ctmCodexPromptImageCompatibility(current, visible) {
  const currentText = _ctmPromptDraftText(current);
  const visibleText = _ctmPromptDraftText(visible);
  if (!_ctmCodexPromptHasImageToken(currentText) && !_ctmCodexPromptHasImageToken(visibleText)) {
    return { compatible: false, exact: false };
  }
  const currentWithoutImages = _ctmCodexPromptWithoutImageTokens(currentText);
  const visibleWithoutImages = _ctmCodexPromptWithoutImageTokens(visibleText);
  const currentCanonical = _ctmCodexPromptCanonicalImageTokens(currentText);
  const visibleCanonical = _ctmCodexPromptCanonicalImageTokens(visibleText);
  const exact = !!(
    (currentWithoutImages && currentWithoutImages === visibleWithoutImages) ||
    (currentCanonical && currentCanonical === visibleCanonical)
  );
  const prefixCompatible = !!(
    currentWithoutImages &&
    visibleWithoutImages &&
    (currentWithoutImages.startsWith(visibleWithoutImages) ||
      visibleWithoutImages.startsWith(currentWithoutImages))
  );
  return {
    compatible: exact || prefixCompatible,
    exact,
  };
}

function _ctmCodexNativeSkillPickerHintLine(text) {
  return /^press\s+enter\s+to\s+insert(?:\s+or\s+esc\s+to\s+close)?$/i.test(String(text || '').trim());
}

function _ctmCodexNativeSkillPickerHeaderLine(text) {
  return /^SKILLS(?:\s|$)/i.test(String(text || '').trim());
}

function _ctmCodexNativeDraftContainsPickerChrome(text) {
  return /SKILLS[\s\S]{0,600}(?:[$/])?[A-Za-z0-9_.:-]{1,80}\s+\d+x(?:\s+|$)/.test(String(text || ''));
}

function _ctmCodexNativeSkillOptionRow(text) {
  let value = String(text || '').replace(/\u00a0/g, ' ').trim();
  if (!value) return false;
  value = value.replace(/^[>›]\s*/, '').trimStart();
  const skillToken = '(?:[$/])?[A-Za-z0-9_.:-]{1,80}';
  if (!new RegExp('^' + skillToken + '(?:\\s|$)').test(value)) return false;
  if (/\[(?:Skill|Plugin)\](?:\s|$)/i.test(value)) return true;
  return new RegExp(
    '^' + skillToken + '\\s+\\d+x(?:\\s+|$)' +
    '(?:codex|claude|opencode|gemini|memda|agents|seen|user|project|workspace|registry|bundled)(?:\\s|$)',
    'i'
  ).test(value);
}

function _ctmCodexNativeSkillSelectionRow(text) {
  const value = String(text || '');
  const firstNonSpace = value.search(/\S/);
  if (firstNonSpace < 0 || value[firstNonSpace] !== '>') return false;
  // Codex's native skill selector is painted inside xterm, and the selected row
  // can look like a prompt fallback because it starts with ">". Keep the test
  // semantic: only rows whose selected tail is a skill option are excluded.
  return _ctmCodexNativeSkillOptionRow(value);
}

function _ctmCodexNativeSkillNameFromOptionRow(text) {
  let value = String(text || '').replace(/\u00a0/g, ' ').trim();
  if (!value) return '';
  value = value.replace(/^[>›]\s*/, '').trimStart();
  if (!_ctmCodexNativeSkillOptionRow(value)) return '';
  const match = value.match(/^[$/]?([A-Za-z0-9_.:-]{1,80})(?:\s|$)/);
  return match ? _terminalSkillSafeName(match[1]) : '';
}

function _ctmCodexNativeVisibleSkillCompletionName(s) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return '';
  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf || typeof buf.getLine !== 'function') return '';
  const rows = Math.max(1, Number(s.term.rows || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const first = viewportY;
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  let firstPickerOption = '';
  let sawPickerContext = false;
  for (let row = first; row <= last; row += 1) {
    const line = buf.getLine(row);
    const text = line ? line.translateToString(true) : '';
    if (_ctmCodexNativeSkillPickerHeaderLine(text) || _ctmCodexNativeSkillPickerHintLine(text)) {
      sawPickerContext = true;
    }
    const name = _ctmCodexNativeSkillNameFromOptionRow(text);
    if (!name) continue;
    if (_ctmCodexNativeSkillSelectionRow(text)) return name;
    if (!firstPickerOption) firstPickerOption = name;
  }
  // Some Codex builds mark the selected completion by style only. When a native
  // picker is visible and no textual selection marker is present, Tab accepts
  // the first visible option, so use it only inside an observed picker context.
  return sawPickerContext ? firstPickerOption : '';
}

function _ctmCodexNativeVisibleSkillCompletionCandidates(s, token) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return [];
  const typed = String(token || '').replace(/^[$/]/, '').toLowerCase();
  if (!typed) return [];
  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf || typeof buf.getLine !== 'function') return [];
  const rows = Math.max(1, Number(s.term.rows || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const first = viewportY;
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  const names = new Set();
  for (let row = first; row <= last; row += 1) {
    const line = buf.getLine(row);
    const name = _ctmCodexNativeSkillNameFromOptionRow(line ? line.translateToString(true) : '');
    if (name && name.toLowerCase().startsWith(typed)) names.add(name);
  }
  return Array.from(names);
}

function _ctmCodexNativeNotePendingCompletion(s, info) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex' || !info || !info.token) return false;
  s._codexNativePendingCompletion = {
    before: info.before || '',
    token: info.token,
    at: Date.now(),
    suffix: '',
    candidates: _ctmCodexNativeVisibleSkillCompletionCandidates(s, info.token),
  };
  return true;
}

function _ctmCodexNativePendingCompletionActive(s, now) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return false;
  const pending = s._codexNativePendingCompletion;
  if (!pending || !pending.token) return false;
  if ((Number(now || Date.now()) - Number(pending.at || 0)) > CODEX_NATIVE_PENDING_COMPLETION_TTL_MS) {
    _ctmCodexNativeClearPendingCompletion(s, 'pending-completion-expired');
    return false;
  }
  return true;
}

function _ctmCodexNativeClearPendingCompletion(s, reason) {
  if (!s || !s._codexNativePendingCompletion) return false;
  s._codexNativePendingCompletionClearReason = reason || '';
  s._codexNativePendingCompletionClearedAt = Date.now();
  s._codexNativePendingCompletion = null;
  return true;
}

function _ctmCodexNativeRecordPendingCompletionSuffix(s, input) {
  if (!_ctmCodexNativePendingCompletionActive(s)) return false;
  const pending = s._codexNativePendingCompletion;
  let suffix = String(pending.suffix || '');
  const data = String(input || '');
  for (let i = 0; i < data.length;) {
    const ch = data[i];
    if (ch === '\x1b') {
      i = _terminalInputDraftEscapeEnd(data, i);
      continue;
    }
    if (ch === '\t') {
      i += 1;
      continue;
    }
    if (ch >= ' ' && ch !== '\x7f') suffix += ch;
    i += 1;
  }
  pending.suffix = suffix;
  pending.at = Date.now();
  return true;
}

function _codexNativeComposerVisibleSkillPicker(s) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf || typeof buf.getLine !== 'function') return false;
  const rows = Math.max(1, Number(s.term.rows || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const first = viewportY;
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  let optionRows = 0;
  let sawPickerChrome = false;
  for (let row = first; row <= last; row += 1) {
    const line = buf.getLine(row);
    const text = line ? line.translateToString(true).replace(/\u00a0/g, ' ').trim() : '';
    if (!text) continue;
    if (_ctmCodexNativeSkillPickerHeaderLine(text) || _ctmCodexNativeSkillPickerHintLine(text)) {
      sawPickerChrome = true;
    }
    if (_ctmCodexNativeSkillOptionRow(text)) optionRows += 1;
    if (optionRows > 0 && (sawPickerChrome || s._codexNativeComposerProviderNavigationActive)) {
      return true;
    }
  }
  return false;
}

function _ctmCodexPromptMarkerCol(text) {
  const value = String(text || '');
  const codexPromptCol = value.lastIndexOf('›');
  if (codexPromptCol >= 0) return codexPromptCol;
  if (_ctmCodexNativeSkillSelectionRow(value)) return -1;
  return value.lastIndexOf('>');
}

function _ctmCodexWrappedLineRange(buf, row, first, last, colsArg) {
  if (!buf || typeof buf.getLine !== 'function') return null;
  const cols = Math.max(1, Number(colsArg || 0));
  let start = Math.max(first, Math.min(last, Number(row) || 0));
  while (start > first) {
    const line = buf.getLine(start);
    if (!line || !line.isWrapped) break;
    if (!_ctmBufferLineReachesWrapBoundary(buf.getLine(start - 1), cols)) break;
    start -= 1;
  }
  let end = start;
  while (end < last) {
    const next = buf.getLine(end + 1);
    if (!next || !next.isWrapped) break;
    if (!_ctmBufferLineReachesWrapBoundary(buf.getLine(end), cols)) break;
    end += 1;
  }
  return { start, end };
}

function _ctmCodexPromptRangeVisibleDraft(buf, start, end, promptCol, cols) {
  let draftStartCol = Number(promptCol || 0) + 1;
  const firstLine = buf?.getLine?.(start);
  const firstText = _ctmBufferLineText(firstLine, false, 0, cols);
  while (draftStartCol < cols && /\s/.test(firstText[draftStartCol] || '')) draftStartCol += 1;
  const parts = [];
  for (let abs = start; abs <= end; abs += 1) {
    const line = buf.getLine(abs);
    if (!line) continue;
    parts.push(_ctmBufferLineText(
      line,
      abs === end,
      abs === start ? draftStartCol : 0,
      cols
    ));
  }
  return {
    draftStartCol,
    visibleDraft: parts.join('').replace(/\s+$/g, ''),
  };
}
