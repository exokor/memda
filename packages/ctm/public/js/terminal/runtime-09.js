'use strict';

function _codexNativeComposerStyledSemanticDraft(draft) {
  const plain = _ctmPromptDraftText(draft).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  const styled = plain
    .replace(/\[(Image #\d+(?::[^\]]*)?|Attached images?:[^\]]+)\]/gi, '\x1b[38;5;220m[$1]\x1b[39m')
    .replace(/(^|\s)([$/][A-Za-z0-9][A-Za-z0-9_.:-]*)/g, '$1\x1b[38;5;75m$2\x1b[39m');
  return { plain, styled };
}

function _codexNativeComposerStyleSemanticPromptBatch(s, data, reason) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return data;
  const raw = String(data || '');
  if (!raw || raw.indexOf('› ') < 0) return data;
  const draft = _ctmPromptDraftText(_terminalInputDraftState(s)?.text || '');
  if (!draft || !_ctmCodexPromptHasImageToken(draft) || !_terminalInputDraftHasNativeCommandTrigger(draft)) return data;
  const { plain, styled } = _codexNativeComposerStyledSemanticDraft(draft);
  if (!plain || plain === styled) return data;
  const needle = `› ${plain}`;
  if (raw.indexOf(needle) < 0) return data;
  s._codexNativeSemanticFrameStyledLast = {
    at: Date.now(),
    draft: plain,
    reason: reason || '',
  };
  return raw.split(needle).join(`› ${styled}\x1b[39m`);
}

function _codexNativeComposerMaybeWriteSemanticPreview(s, draft, opts) {
  opts = opts || {};
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (!_activeTerminalHasFocus(s)) return false;
  const { plain, styled } = _codexNativeComposerStyledSemanticDraft(draft);
  if (!plain || !_terminalInputDraftHasNativeCommandTrigger(plain)) return false;
  if (_terminalInputDraftLooksLikeImageReferencePaste(plain)) return false;
  const hasImageToken = _ctmCodexPromptHasImageToken(plain);
  if (!hasImageToken) {
    // Plain Codex composer text is provider-owned. CTM may use the external
    // prompt-row overlay for missing suffix text, but must not write a
    // replacement prompt row into xterm; that races native picker redraws and
    // can destroy provider-owned colors/selection state.
    s._codexNativeSemanticPreviewDraft = plain;
    s._codexNativeSemanticPreviewAt = Date.now();
    s._codexNativeSemanticPreviewLastLen = 0;
    return false;
  }
  if (_terminalWriteOrSyncActive(s)) return false;

  const anchor = _ctmCodexNativePromptAnchor(s, plain);
  if (!anchor) {
    s._codexNativeSemanticPreviewDraft = plain;
    s._codexNativeSemanticPreviewAt = Date.now();
    s._codexNativeSemanticPreviewLastLen = 0;
    return false;
  }
  if (!anchor.promptVisible && !hasImageToken) {
    s._codexNativeSemanticPreviewDraft = plain;
    s._codexNativeSemanticPreviewAt = Date.now();
    s._codexNativeSemanticPreviewLastLen = 0;
    return false;
  }
  const shownLen = Math.max(0, Math.min(Number(anchor.shownLen || 0), plain.length));
  const cols = Math.max(1, Number(s.term.cols || 0));
  const rows = Math.max(1, Number(s.term.rows || 0));
  const providerNavigationActive = _codexNativeComposerProviderNavigationActive(s);
  const skillPickerVisible = _codexNativeComposerVisibleSkillPicker(s);
  const canProjectPromptRow = false;
  if (providerNavigationActive || skillPickerVisible) {
    // A visible Codex picker/no-match frame owns its option rows. CTM must not
    // project a semantic preview into xterm while that native frame is active.
    // Cursor-only repair remains in _repairCodexNativeComposerCursor so it is
    // observable, debounced, and retried consistently.
    s._codexNativeSemanticPreviewDraft = plain;
    s._codexNativeSemanticPreviewAt = Date.now();
    s._codexNativeSemanticPreviewLastLen = shownLen;
    return false;
  }
  if (_ctmCodexNativePendingCompletionActive(s)) {
    s._codexNativeSemanticPreviewDraft = plain;
    s._codexNativeSemanticPreviewAt = Date.now();
    s._codexNativeSemanticPreviewLastLen = shownLen;
    return false;
  }
  const alreadyComplete = !!anchor.fullVisible && shownLen >= plain.length;
  const tokensAlreadyStyled = !hasImageToken || _ctmCodexNativePromptHasSemanticTokenColors(s, plain);
  if (alreadyComplete && hasImageToken && !tokensAlreadyStyled && !opts.forcePreview) {
    // Full prompt text that only lacks semantic colors must be fixed before it
    // reaches xterm, in _codexNativeComposerStyleSemanticPromptBatch. Rewriting
    // it here would be a second repaint path and can flash during typing.
    s._codexNativeSemanticPreviewDraft = plain;
    s._codexNativeSemanticPreviewAt = Date.now();
    s._codexNativeSemanticPreviewLastLen = plain.length;
    return false;
  }
  if (alreadyComplete && tokensAlreadyStyled) {
    s._codexNativeSemanticPreviewDraft = plain;
    s._codexNativeSemanticPreviewAt = Date.now();
    s._codexNativeSemanticPreviewLastLen = plain.length;
    return false;
  }
  if (anchor.promptVisible && !opts.forcePreview) {
    const canBridgePromptRow = canProjectPromptRow || !!(
      hasImageToken &&
      shownLen === 0
    );
    if (!canBridgePromptRow) {
      s._codexNativeSemanticPreviewDraft = plain;
      s._codexNativeSemanticPreviewAt = Date.now();
      s._codexNativeSemanticPreviewLastLen = shownLen;
      return false;
    }
  }

  const promptCol = Math.max(0, Math.min(cols - 1, Number(anchor.promptBaseX || 0)));
  const promptRow = Math.max(0, Math.min(rows - 1, Number(anchor.promptBaseY || anchor.baseY || 0)));
  if (promptCol + 2 + plain.length >= cols) return false;

  const screenRow = promptRow + 1;
  const promptScreenCol = promptCol + 1;
  const cursorScreenCol = Math.max(1, Math.min(cols, promptCol + 3 + plain.length));
  const previousLen = Math.max(0, Number(s._codexNativeSemanticPreviewLastLen || 0));
  const clearTail = ' '.repeat(Math.max(0, previousLen - plain.length));
  const data = `\x1b[${screenRow};${promptScreenCol}H› ${styled}\x1b[39m\x1b[K${clearTail}` +
    `\x1b[${screenRow};${cursorScreenCol}H`;

  s._codexNativeSemanticPreviewDraft = plain;
  s._codexNativeSemanticPreviewAt = Date.now();
  s._codexNativeSemanticPreviewLastLen = plain.length;
  _terminalWriteTracked(s, data, 'codex-native-semantic-preview', () => {
    _flushTerminalPaintNudge(s, 'codex-native-semantic-preview');
    try { _alignXtermHelperTextareaToViewport(s); } catch {}
  });
  return true;
}

function _codexNativeComposerCancelSemanticPreview(s, reason) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (s._codexNativeSemanticPreviewTimer) {
    clearTimeout(s._codexNativeSemanticPreviewTimer);
    s._codexNativeSemanticPreviewTimer = null;
  }
  s._codexNativeSemanticPreviewPendingDraft = '';
  s._codexNativeSemanticPreviewPendingReason = '';
  s._codexNativeSemanticPreviewDraft = '';
  s._codexNativeSemanticPreviewLastLen = 0;
  s._codexNativeSemanticPreviewCancelReason = reason || '';
  s._codexNativeSemanticPreviewCanceledAt = Date.now();
  return true;
}

function _scheduleCodexNativeComposerSemanticPreview(s, draft, reason, delayMs) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  const plain = _ctmPromptDraftText(draft);
  if (!plain || !_terminalInputDraftHasNativeCommandTrigger(plain)) return false;
  s._codexNativeSemanticPreviewPendingDraft = plain;
  s._codexNativeSemanticPreviewPendingReason = reason || '';
  if (s._codexNativeSemanticPreviewTimer) {
    clearTimeout(s._codexNativeSemanticPreviewTimer);
    s._codexNativeSemanticPreviewTimer = null;
  }
  s._codexNativeSemanticPreviewSeq = (Number(s._codexNativeSemanticPreviewSeq || 0) + 1) >>> 0;
  s._codexNativeSemanticPreviewDraft = plain;
  s._codexNativeSemanticPreviewAt = Date.now();
  s._codexNativeSemanticPreviewLastLen = 0;
  return false;
}

function _codexNativeComposerRefreshObservedDraft(s, reason) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (!_activeTerminalHasFocus(s)) return false;
  _terminalInputDraftPrimeForCodexNativeComposer(s, { allowDuringBusy: true });
  const draft = _ctmPromptDraftText(_terminalInputDraftState(s)?.text || '');
  if (!draft || !_terminalInputDraftHasNativeCommandTrigger(draft)) return false;
  if (!(_codexNativeComposerInputActive(s) || _codexNativeComposerPredictedActive(s))) return false;
  _ctmCodexNativeClearDuplicatePromptRows(s, draft, reason || 'observed-draft-refresh');
  if (_codexNativeComposerMaybeWriteSemanticPreview(s, draft, { allowPlain: true, deferDelayMs: 0, syncBridgeOverlay: true })) {
    return true;
  }
  return false;
}

function _scheduleCodexDraftScan(s, reason) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (window.CTM_CODEX_DRAFT_SCAN === false) {
    return _codexNativeComposerRefreshObservedDraft(s, reason || 'legacy-draft-scan');
  }
  if (s._codexDraftScanTimer) clearTimeout(s._codexDraftScanTimer);
  s._codexDraftScanTimer = setTimeout(() => {
    s._codexDraftScanTimer = null;
    if (s.writer?.queue || s.writer?._chunking) return;
    s._ctmCodexDraftScanCount = Number(s._ctmCodexDraftScanCount || 0) + 1;
    s._ctmCodexDraftScanTimes = [...(s._ctmCodexDraftScanTimes || []).slice(-31), performance.now()];
    void _ctmCodexPromptViewportAnalysisCooperative(s).then(() => {
      if (s.writer?.queue || s.writer?._chunking) return;
      _codexNativeComposerRefreshObservedDraft(s, reason || 'debounced-draft-scan');
    });
  }, CTM_CODEX_DRAFT_SCAN_MS);
  return true;
}

function _codexNativeComposerScheduleSemanticPreviewBurst(s, draft, reason) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  const plain = _ctmPromptDraftText(draft);
  if (!plain || !_ctmCodexPromptHasImageToken(plain)) return false;
  if (s._codexNativeSemanticPreviewBurstTimer) {
    clearTimeout(s._codexNativeSemanticPreviewBurstTimer);
    s._codexNativeSemanticPreviewBurstTimer = null;
  }
  s._codexNativeSemanticPreviewBurstSeq = (Number(s._codexNativeSemanticPreviewBurstSeq || 0) + 1) >>> 0;
  s._codexNativeSemanticPreviewDraft = plain;
  s._codexNativeSemanticPreviewAt = Date.now();
  s._codexNativeSemanticPreviewLastLen = 0;
  return false;
}

function _terminalSkillsApi(path) {
  const token = encodeURIComponent(state.token || '');
  return `/api${path}${path.indexOf('?') >= 0 ? '&' : '?'}token=${token}`;
}

function _terminalSkillState(s) {
  if (!s._terminalSkill) s._terminalSkill = { draft: '', trigger: null, pending: '', captureStart: null };
  return s._terminalSkill;
}

function _terminalCodexInputEnhancementsEnabled() {
  if (!_terminalCodexInputEnhancementsKeyCleared) {
    _terminalCodexInputEnhancementsKeyCleared = true;
    try {
      // This used to be a local debug opt-in. Leaving the flag honored in real
      // browsers lets CTM's terminal picker/local echo fight Codex's native
      // composer, which detaches the cursor from `$skill` prompts. Clear the old
      // flag and always let Codex own its terminal input path.
      if (localStorage.getItem(TERMINAL_CODEX_INPUT_ENHANCEMENTS_KEY) != null) {
        localStorage.removeItem(TERMINAL_CODEX_INPUT_ENHANCEMENTS_KEY);
      }
    } catch {
    }
  }
  return false;
}

function _terminalSkillEnabledForSession(s) {
  const agentType = _clientAgentTypeForSession(s);
  // Codex has native skill and image-paste handling. CTM must not layer its
  // terminal picker/local echo on top of the native composer.
  if (agentType === 'codex') return _terminalCodexInputEnhancementsEnabled();
  return false;
}

function _terminalSkillSafeName(name) {
  const value = String(name || '').trim();
  return /^[A-Za-z0-9_.:-]{1,80}$/.test(value) ? value : '';
}

function _terminalSkillFindTrigger(text) {
  const value = String(text || '');
  const slashIdx = value.lastIndexOf('/');
  const dollarIdx = value.lastIndexOf('$');
  const idx = Math.max(slashIdx, dollarIdx);
  if (idx < 0) return null;
  if (idx > 0 && !/[\s\n]/.test(value[idx - 1])) return null;
  const query = value.slice(idx + 1);
  if (/\s/.test(query)) return null;
  return { idx, char: idx === dollarIdx ? '$' : '/', query };
}

function _terminalSkillCaptureActive(st) {
  return !!(st && typeof st.pending === 'string' && st.pending.length > 0 && Number.isFinite(st.captureStart));
}

function _terminalSkillClearCapture(st) {
  if (!st) return;
  st.pending = '';
  st.captureStart = null;
}

function _terminalSkillCancelCapture(id) {
  const s = state.sessions.get(id);
  const st = s ? _terminalSkillState(s) : null;
  if (_terminalSkillCaptureActive(st)) {
    st.draft = st.draft.slice(0, st.captureStart);
    st.trigger = null;
    _terminalSkillClearCapture(st);
  }
  _terminalSkillHide(id);
}

function _terminalSkillFlushCapture(id) {
  const s = state.sessions.get(id);
  const st = s ? _terminalSkillState(s) : null;
  if (!_terminalSkillCaptureActive(st)) return false;
  const pending = st.pending;
  _terminalSkillClearCapture(st);
  _terminalSkillHide(id);
  if (pending) _terminalForwardObservedInput(id, pending, { resolveWaiting: false, feed: false });
  return true;
}

function _terminalSkillSelectionInput(id, text) {
  const s = state.sessions.get(id);
  if (_clientAgentTypeForSession(s) === 'codex') return '\x1b[200~' + text + '\x1b[201~';
  return text;
}

function _terminalSkillAutocompletePath(id, trigger) {
  const s = state.sessions.get(id);
  const params = new URLSearchParams();
  params.set('q', trigger.query || '');
  params.set('mode', 'terminal');
  const agentType = _clientAgentTypeForSession(s);
  if (agentType && agentType !== 'shell') params.set('agent', agentType);
  const cwd = s?.meta?.cwd || s?.cwd || s?.meta?.project || s?.project || '';
  if (cwd) params.set('cwd', cwd);
  // A session on another machine gets that machine's skill list.
  if (id) params.set('sessionId', String(id));
  return `/skills/autocomplete?${params.toString()}`;
}

function _terminalSkillSourceLabel(skill) {
  const source = String(skill?.source || '').toLowerCase();
  if (!source) return '';
  if (source === 'session') return 'seen';
  if (source.startsWith('codex-')) return 'codex';
  if (source.startsWith('claude-')) return 'claude';
  if (source.startsWith('opencode-')) return 'opencode';
  if (source.startsWith('gemini-')) return 'gemini';
  if (source.startsWith('agents-')) return 'agents';
  if (source === 'workspace' || source === 'user' || source === 'bundled' || source === 'registry' || source === 'project') return 'memda';
  return source.replace(/-user$|-project$/, '');
}

function _terminalSkillHide(id, opts) {
  opts = opts || {};
  if (!opts.force && id && _terminalSkillPickerSessionId && id !== _terminalSkillPickerSessionId) return;
  _terminalSkillPickerRequestSeq++;
  const picker = document.getElementById('slash-picker');
  if (picker && picker.dataset.owner === 'terminal') {
    picker.style.display = 'none';
    delete picker.dataset.owner;
  }
  _terminalSkillPickerSessionId = null;
  _terminalSkillPickerItems = [];
  _terminalSkillPickerIdx = 0;
}

function _terminalSkillAbortForCodexNativeInput(id, data) {
  const s = state.sessions.get(id);
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  _terminalCodexInputEnhancementsEnabled();
  const st = s._terminalSkill;
  const picker = document.getElementById('slash-picker');
  const terminalPickerVisible = !!(
    picker && picker.dataset.owner === 'terminal' && picker.style.display !== 'none'
  );
  if (!_codexNativeComposerOwnsInput(s, data) && !_terminalSkillCaptureActive(st) && !terminalPickerVisible) return false;
  if (st) {
    st.draft = '';
    st.trigger = null;
    _terminalSkillClearCapture(st);
  }
  _terminalSkillHide(id, { force: true });
  return true;
}

function _terminalSkillUpdateHighlight() {
  document.querySelectorAll('#slash-picker-list .slash-picker-item')
    .forEach((el, i) => el.classList.toggle('active', i === _terminalSkillPickerIdx));
}

function _terminalSkillPositionPicker(id, picker) {
  const s = state.sessions.get(id);
  const screen = s?.container?.querySelector?.('.xterm-screen');
  const helper = s?.container?.querySelector?.('.xterm-helper-textarea');
  let rect = helper ? helper.getBoundingClientRect() : null;
  if (!rect || rect.left <= 0 || rect.top <= 0 || rect.width > 80 || rect.height > 80) {
    const screenRect = screen ? screen.getBoundingClientRect() : null;
    if (screenRect) {
      rect = {
        left: screenRect.left + 24,
        right: screenRect.left + 24,
        top: screenRect.bottom - 24,
        bottom: screenRect.bottom - 8,
      };
    }
  }
  if (!rect) return;
  picker.style.display = 'block';
  const width = picker.offsetWidth || 260;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  picker.style.left = left + 'px';
  picker.style.top = (rect.top - picker.offsetHeight - 6) + 'px';
  if (picker.getBoundingClientRect().top < 0) {
    picker.style.top = (rect.bottom + 6) + 'px';
  }
}

function _terminalSkillRender(id, items, triggerChar) {
  const picker = document.getElementById('slash-picker');
  const list = document.getElementById('slash-picker-list');
  if (!picker || !list || !items.length) {
    _terminalSkillHide(id);
    return;
  }
  if (picker.parentElement !== document.body) document.body.appendChild(picker);
  picker.dataset.owner = 'terminal';
  list.textContent = '';
  items.forEach((skill, i) => {
    const safeName = _terminalSkillSafeName(skill && skill.name);
    if (!safeName) return;
    const item = document.createElement('div');
    item.className = 'slash-picker-item' + (i === _terminalSkillPickerIdx ? ' active' : '');
    item.dataset.idx = String(i);
    item.onmousedown = (e) => {
      e.preventDefault();
      _terminalSkillSelect(id, i);
    };
    const name = document.createElement('span');
    name.className = 'skill-name';
    name.textContent = triggerChar + safeName;
    item.appendChild(name);
    if (skill.frequency > 0) {
      const freq = document.createElement('span');
      freq.className = 'skill-freq';
      freq.textContent = skill.frequency + 'x';
      item.appendChild(freq);
    }
    const sourceLabel = _terminalSkillSourceLabel(skill);
    if (sourceLabel) {
      const source = document.createElement('span');
      source.className = 'skill-source';
      source.textContent = sourceLabel;
      item.appendChild(source);
    }
    list.appendChild(item);
  });
  _terminalSkillPositionPicker(id, picker);
}

function _terminalSkillMaybeShow(id) {
  const s = state.sessions.get(id);
  if (!s || !s.term) return;
  if (!_terminalSkillEnabledForSession(s)) {
    _terminalSkillHide(id, { force: _clientAgentTypeForSession(s) === 'codex' });
    return;
  }
  const st = _terminalSkillState(s);
  const trigger = _terminalSkillFindTrigger(st.draft);
  st.trigger = trigger;
  if (!trigger) {
    _terminalSkillHide(id);
    return;
  }

  const requestSeq = ++_terminalSkillPickerRequestSeq;
  _terminalSkillPickerSessionId = id;
  fetch(_terminalSkillsApi(_terminalSkillAutocompletePath(id, trigger)))
    .then(r => r.json())
    .then(items => {
      if (requestSeq !== _terminalSkillPickerRequestSeq || _terminalSkillPickerSessionId !== id) return;
      const safeItems = Array.isArray(items)
        ? items.map(skill => ({ ...skill, name: _terminalSkillSafeName(skill && skill.name) })).filter(skill => skill.name)
        : [];
      if (!safeItems.length) {
        const latest = state.sessions.get(id);
        const latestSt = latest ? _terminalSkillState(latest) : null;
        if (_terminalSkillCaptureActive(latestSt)) _terminalSkillFlushCapture(id);
        else _terminalSkillHide(id);
        return;
      }
      _terminalSkillPickerItems = safeItems;
      _terminalSkillPickerIdx = Math.min(_terminalSkillPickerIdx, safeItems.length - 1);
      if (_terminalSkillPickerIdx < 0) _terminalSkillPickerIdx = 0;
      _terminalSkillRender(id, safeItems, trigger.char);
    })
    .catch(() => {
      const latest = state.sessions.get(id);
      const latestSt = latest ? _terminalSkillState(latest) : null;
      if (_terminalSkillCaptureActive(latestSt)) _terminalSkillFlushCapture(id);
      else _terminalSkillHide(id);
    });
}

function _terminalSkillObserveInput(id, data) {
  const s = state.sessions.get(id);
  if (!s || !s.term) return;
  if (_terminalSkillAbortForCodexNativeInput(id, data)) return;
  if (!_terminalSkillEnabledForSession(s)) return;
  const st = _terminalSkillState(s);
  const text = String(data || '');
  if (!text) return;
  let changed = false;
  for (const ch of text) {
    if (ch === '\x1b') {
      _terminalSkillHide(id);
      return;
    }
    if (ch === '\r' || ch === '\n' || ch === '\x03' || ch === '\x04' || ch === '\x15') {
      st.draft = '';
      changed = true;
      continue;
    }
    if (ch === '\x17') {
      st.draft = st.draft.replace(/\s*\S+\s*$/, '');
      changed = true;
      continue;
    }
    if (ch === '\x7f' || ch === '\b') {
      st.draft = st.draft.slice(0, -1);
      changed = true;
      continue;
    }
    if (ch === '\t') continue;
    if (ch >= ' ') {
      st.draft += ch;
      changed = true;
    }
  }
  if (changed) {
    if (text.length === 1) _terminalSkillMaybeShow(id);
    else _terminalSkillHide(id);
  }
}

function _terminalSkillPickerVisibleFor(id) {
  const picker = document.getElementById('slash-picker');
  return !!(picker && picker.dataset.owner === 'terminal' &&
    picker.style.display !== 'none' && _terminalSkillPickerSessionId === id);
}

function _terminalSkillMove(id, delta) {
  if (!_terminalSkillPickerVisibleFor(id)) return false;
  if (!_terminalSkillPickerItems.length) return true;
  _terminalSkillPickerIdx = Math.max(0, Math.min(_terminalSkillPickerItems.length - 1, _terminalSkillPickerIdx + delta));
  _terminalSkillUpdateHighlight();
  return true;
}

function _codexNativeComposerPredictedActive(s) {
  return !!(s && Number(s._codexNativeComposerPredictedActiveUntil || 0) > Date.now());
}

function _codexNativeComposerQuietActive(s) {
  return !!(s && s.term &&
    _clientAgentTypeForSession(s) === 'codex' &&
    _codexComposerInputActive(s) &&
    _activeTerminalHasFocus(s));
}

function _codexNativeComposerLayoutHoldActive(s) {
  return !!(s && s.term &&
    _clientAgentTypeForSession(s) === 'codex' &&
    (
      _terminalInputDraftHasContent(s) ||
      _codexNativeComposerPredictedActive(s) ||
      _codexNativeComposerEditingActive(s) ||
      _codexNativeComposerProviderNavigationActive(s) ||
      _codexNativeComposerVisibleSkillPicker(s) ||
      _codexNativeComposerQuietActive(s)
    ));
}

function _codexNativeComposerDraftActive(s) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex') return false;
  const draft = String(_terminalInputDraftState(s)?.text || '');
  return !!(draft && _terminalInputDraftHasNativeCommandTrigger(draft));
}

