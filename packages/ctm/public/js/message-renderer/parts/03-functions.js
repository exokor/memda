// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0165 */

  // ------------------------------------------------------------------
  // Review-page renderers — return HTML strings. The page batches many
  // groups into one big string, sanitizes via DOMPurify, then sets
  // innerHTML — this preserves chunked-render performance for huge
  // sessions.
  // ------------------------------------------------------------------

  // Rehydrated Memda errors were rendering the raw stored text
  // verbatim (no card, no disclosure, no action) — see
  // memda-session.js:12771-12816 for the live-path card this mirrors.
  //
  // Older rows may still carry the raw provider JSON
  // as a `... Details: {...}` tail appended to the plain-language sentence.
  // Split that tail out so it only ever appears inside the collapsed
  // <details>, never as primary text.
  function _splitMemdaErrorDetailsTail(text) {
    const str = String(text || '');
    const idx = str.indexOf('Details: {');
    if (idx === -1) return { primary: str, raw: '' };
    return { primary: str.slice(0, idx).trim(), raw: str.slice(idx + 'Details: '.length).trim() };
  }/* @split-end s0165 */
/* @split-statement s0168 */
  function _safeRemediationUrl(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    if (raw.startsWith('/') && !raw.startsWith('//')) return raw; // same-origin path
    let parsed;
    try {
      parsed = new URL(raw);
    } catch (err) {
      return ''; // unparseable — refuse rather than emit an attacker-shaped href
    }
    if (parsed.protocol !== 'https:') return '';
    return S._MEMDA_REMEDIATION_HOSTS.indexOf(parsed.hostname.toLowerCase()) !== -1 ? parsed.href : '';
  }/* @split-end s0168 */
/* @split-statement s0169 */

  // Returns an HTML card string, or null when there is nothing structured to
  // show — no `metadata.providerError` AND no embedded raw-JSON tail
  // in the stored text. The caller falls through to the pre-existing
  // generic rendering in that case, so ordinary legacy history (the common
  // case) renders exactly as it does today.
  function _renderMemdaErrorCard(m, i, time) {
    const providerError = m && m.metadata && m.metadata.providerError && typeof m.metadata.providerError === 'object'
      ? m.metadata.providerError
      : null;
    const rawText = String((m && m.text) || '').replace(/^\[Memda (?:error|aborted)\]\s*/i, '');

    let title = '';
    let body = '';
    let raw = '';
    let remediation = null;

    if (providerError) {
      title = String(providerError.title || 'AI provider failed');
      const bodySplit = _splitMemdaErrorDetailsTail(providerError.userMessage || providerError.message || rawText);
      body = bodySplit.primary || S._MEMDA_ERROR_DEFAULT_BODY;
      raw = String(providerError.rawMessage || bodySplit.raw || '');
      if (providerError.remediation && typeof providerError.remediation === 'object') {
        const safeUrl = _safeRemediationUrl(providerError.remediation.url);
        if (safeUrl) remediation = { label: providerError.remediation.label, url: safeUrl };
      }
    } else {
      const split = _splitMemdaErrorDetailsTail(rawText);
      if (!split.raw) return null; // nothing structured — let the caller fall through
      body = split.primary || S._MEMDA_ERROR_DEFAULT_BODY;
      raw = split.raw;
    }

    let html = '<div class="review-msg ' + escHtml((m && m.role) || 'system')
      + ' memda-error-msg key-msg' + (providerError ? ' provider' : '') + '">'
      + '<div class="msg-header">'
      + '<span class="msg-role">' + escHtml('Memda Error') + '</span>'
      + '<span class="msg-time">' + escHtml(time) + '</span>'
      + '</div>'
      + '<div class="msg-text" data-msg-idx="' + i + '">';
    if (title) html += '<div class="memda-error-title">' + escHtml(title) + '</div>';
    html += '<div class="memda-error-body">' + escHtml(body) + '</div>';
    if (raw) {
      html += '<details class="memda-error-details"'
        // The provider-details <details> is a disclosure host (kind `memda-err`).
        + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('memda-err', m, raw) : '')
        + '><summary>Provider details</summary><pre>' + escHtml(raw) + '</pre></details>';
    }
    if (remediation) {
      html += '<div class="memda-error-actions"><a class="memda-session-action-btn primary" href="'
        + escHtml(remediation.url) + '" target="_blank" rel="noopener noreferrer">'
        + escHtml(remediation.label || 'Open') + '</a></div>';
    }
    html += '</div></div>';
    return html;
  }/* @split-end s0169 */
/* @split-statement s0175 */

  function _operationalAnchor(g) {
    return (g && g.call && g.call.m) || (g && g.result && g.result.m) || (g && g.m) || null;
  }/* @split-end s0175 */
/* @split-statement s0176 */

  function _operationalRole(run) {
    const anchor = run.map(_operationalAnchor).find(Boolean) || {};
    const meta = S.MR.messageMeta(anchor) || {};
    const provider = String(meta.provider || '').toLowerCase();
    if (anchor.agentLabel || anchor.roleLabel) return anchor.agentLabel || anchor.roleLabel;
    if (provider === 'codex' || provider === 'openai') return 'Codex';
    if (provider === 'claude' || provider === 'anthropic') return 'Claude';
    if (provider === 'memda' || provider === 'memda') return 'Memda';
    return 'Work';
  }/* @split-end s0176 */
/* @split-statement s0177 */

  function _operationalEntry(g) {
    if (g.type === 'message' && g.msgType === 'thinking') {
      const meta = S.MR.messageMeta(g.m) || {};
      return {
        kind: 'reasoning',
        label: 'Reasoning',
        text: meta.encrypted ? '(encrypted by the provider)' : P.browserPart2._textAfterMarkerLine(g.m.text),
        startAt: g.m.timestamp,
        status: 'done',
        sourceGroup: g,
      };
    }
    const call = g.call && g.call.m;
    const result = g.result && g.result.m;
    const callMeta = call ? (S.MR.messageMeta(call) || {}) : {};
    const resultMeta = result ? (S.MR.messageMeta(result) || {}) : {};
    const status = result
      ? (P.browserPart2._toolResultStatus(resultMeta).status === 'error' ? 'error' : 'done')
      : 'running';
    const reportedDuration = Number(resultMeta.durationMs);
    let startAt = call && call.timestamp;
    if (!startAt && result && result.timestamp && Number.isFinite(reportedDuration)) {
      const resultTime = Date.parse(result.timestamp);
      if (Number.isFinite(resultTime)) startAt = resultTime - reportedDuration;
    }
    return {
      kind: 'tool',
      id: callMeta.callId || resultMeta.callId || '',
      label: P.browserPart2._toolCardTitle(callMeta.kind ? callMeta : { kind: 'tool_call', tool: resultMeta.tool }),
      startAt,
      endAt: result && result.timestamp,
      durationMs: Number.isFinite(reportedDuration) ? reportedDuration : null,
      status,
      sourceGroup: g,
    };
  }/* @split-end s0177 */
/* @split-statement s0179 */

  function _renderToolCallGroup(run, options) {
    const model = S.MR.buildOperationalTurnModel(run, options);
    if (!model || !S.TurnSteps) return run.map(S.MR.renderGroup).join('');
    return S.TurnSteps.renderGroupHtml(model, {
      roleLabel: model.roleLabel,
      renderReasoning: (card) => '<div class="thinking-block">' + S.MR.formatMsgText(card.text) + '</div>',
      renderTool: (tool) => S.MR.renderGroup(tool.sourceGroup),
    });
  }/* @split-end s0179 */
/* @split-statement s0180 */

  // An "operational" group is a tool-card step the transcript folds into the
  // "Tools" disclosure. Reasoning/"Thinking" rows are never folded
  // into tool groups any more — each renders its own standalone disclosure
  // (MR.renderReasoningRecordHtml), so buildTurns keeps them out of
  // turn.responses entirely and this predicate no longer considers them.
  function _isOperationalActivityGroup(g) {
    if (!g) return false;
    return g.type === 'tool-card';
  }/* @split-end s0180 */
/* @split-statement s0184 */

  function _createWarningItemRow(evt, time) {
    const text = evt && evt.data ? String(evt.data.text || '') : '';
    const info = P.browserPart1._codexWarningInfo(text) || { id: 'warning', label: 'warning' };
    const row = document.createElement('div');
    row.className = 'review-msg assistant codex-warning-item';
    if (evt?.data?.parentUuid) row.dataset.parentUuid = evt.data.parentUuid;
    if (time) row.dataset.time = time;
    row.dataset.warningId = info.id;
    row.dataset.warningLabel = info.label;
    row.dataset.warningKey = text.replace(/\s+/g, ' ').trim();

    const header = document.createElement('div');
    header.className = 'msg-header';
    const role = document.createElement('span');
    role.className = 'msg-role';
    role.textContent = 'Warning';
    const preview = document.createElement('span');
    preview.className = 'thought-preview';
    preview.textContent = P.browserPart1._warningPreview(text);
    if (time) {
      const t = document.createElement('span');
      t.className = 'msg-time';
      t.textContent = time;
      header.appendChild(role);
      header.appendChild(preview);
      header.appendChild(t);
    } else {
      header.appendChild(role);
      header.appendChild(preview);
    }
    row.appendChild(header);
    const body = document.createElement('div');
    body.className = 'msg-text';
    const safe = (typeof DOMPurify !== 'undefined')
      ? DOMPurify.sanitize(S.MR.formatMsgText(text))
      : S.MR.formatMsgText(text);
    body.innerHTML = safe;
    row.appendChild(body);
    return row;
  }/* @split-end s0184 */
/* @split-statement s0187 */

  function _createSystemActivityItemRow(evt, time) {
    const text = _conversationEventTextValue(evt);
    const row = document.createElement('div');
    row.className = 'review-msg system system-activity-item';
    if (evt?.data?.parentUuid) row.dataset.parentUuid = evt.data.parentUuid;
    if (time) row.dataset.time = time;
    row.dataset.systemPreview = _summaryPreview(text) || 'No details recorded';

    const header = document.createElement('div');
    header.className = 'msg-header';
    const role = document.createElement('span');
    role.className = 'msg-role';
    role.textContent = 'System';
    const preview = document.createElement('span');
    preview.className = 'thought-preview';
    preview.textContent = row.dataset.systemPreview;
    header.appendChild(role);
    header.appendChild(preview);
    if (time) {
      const t = document.createElement('span');
      t.className = 'msg-time';
      t.textContent = time;
      header.appendChild(t);
    }
    row.appendChild(header);

    const body = document.createElement('div');
    body.className = 'msg-text';
    if (text) {
      const formatted = S.MR.formatMsgText(P.browserPart1._messageTextForDisplay(text));
      body.innerHTML = (typeof DOMPurify !== 'undefined') ? DOMPurify.sanitize(formatted) : formatted;
    } else {
      const empty = document.createElement('span');
      empty.className = 'msg-empty';
      empty.textContent = '(no details recorded)';
      body.appendChild(empty);
    }
    row.appendChild(body);
    return row;
  }/* @split-end s0187 */
/* @split-statement s0188 */

  function _isLowValueSystemSummary(evt, text, toolUses) {
    if (String(text || '').trim()) return false;
    if (Array.isArray(toolUses) && toolUses.length) return false;
    const data = evt && evt.data && typeof evt.data === 'object' ? evt.data : {};
    const content = data.content ?? evt?.content;
    if (content == null) return true;
    return !_conversationContentToText(content).trim();
  }/* @split-end s0188 */
/* @split-statement s0195 */

  function _conversationContentToText(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map((part) => {
        if (!part) return '';
        if (typeof part === 'string') return part;
        if (part.type === 'text' || part.type === 'input_text') return part.text || part.content || '';
        if (part.type === 'tool_result') return part.content || part.text || '';
        if (part.type === 'tool_use') return '[Tool: ' + (part.name || 'tool') + ']';
        if (part.text || part.content || part.message) return part.text || part.content || part.message;
        return '';
      }).filter(Boolean).join('\n');
    }
    if (content && typeof content === 'object') {
      if (content.text || content.content || content.message) return _conversationContentToText(content.text || content.content || content.message);
      try { return JSON.stringify(content); } catch { return String(content); }
    }
    return String(content || '');
  }/* @split-end s0195 */
/* @split-statement s0196 */

  function _conversationEventTextValue(evt) {
    const data = evt && evt.data && typeof evt.data === 'object' ? evt.data : {};
    return _conversationContentToText(
      data.text ?? data.message ?? data.content ?? evt?.text ?? evt?.message ?? evt?.content ?? ''
    ).trim();
  }/* @split-end s0196 */
/* @split-statement s0197 */

  function _stripSystemReminderText(text) {
    return String(text || '')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
      .replace(/<\/?system-reminder[^>]*>/gi, '')
      .trim();
  }/* @split-end s0197 */
/* @split-statement s0198 */

  // Older code sniffed text tags here (<system-reminder>,
  // the task-notification tag, toolu_ …): a kind-carrying row is already typed at
  // ingest, so only the structural checks (explicit system markers, a
  // tool-result/tool-use content array, or empty text) remain for kind-less
  // live-tail events.
  function _isSystemOnlyUserEvent(evt, text) {
    const data = evt && evt.data && typeof evt.data === 'object' ? evt.data : {};
    if (data.kind) return data.kind !== 'user_prompt';
    if (data.system === true || data.isSystem === true || data.role === 'system') return true;
    const content = data.content ?? evt?.content;
    if (Array.isArray(content) && content.some(part => part && (part.type === 'tool_result' || part.type === 'tool_use'))) return true;
    const raw = String(text || '');
    if (!raw) return true;
    if (raw.includes('<system-reminder>') && !_stripSystemReminderText(raw)) return true;
    return false;
  }/* @split-end s0198 */
/* @split-statement s0201 */
  function _headerlessReason(promptEvt, role) {
    if (!S._ROLES.includes(role)) return 'role-not-in-roles';
    const text = _conversationEventTextValue(promptEvt);
    if (role === 'user' && _isSystemOnlyUserEvent(promptEvt, text)) return 'system-only';
    if (text) {
      const probe = document.createElement('div');
      probe.innerHTML = S.MR.formatMsgText(P.browserPart1._messageTextForDisplay(text));
      if (!P.browserPart1._hasMeaningfulMarkdownContent(probe)) return 'no-meaningful-markdown';
    }
    return 'render-null';
  }/* @split-end s0201 */
/* @split-statement s0202 */
  function _recordHeaderlessCard(promptEvt, role, turn, opts, reasonOverride) {
    try {
      const reason = reasonOverride || _headerlessReason(promptEvt, role);
      const sessionId = (opts && (opts.sessionId || (opts.ctx && opts.ctx.sessionId))) || '';
      const dedupeKey = sessionId + '|' + String((turn && (turn.turnId || turn.key)) || '') + '|' + reason;
      if (S._headerlessReported.has(dedupeKey)) return;
      S._headerlessReported.add(dedupeKey);
      S._headerlessCounts[reason] = (S._headerlessCounts[reason] || 0) + 1;
      if (typeof _sendClientDiagBeacon === 'function' && sessionId) {
        _sendClientDiagBeacon(sessionId, 'conversation_card_headerless_total', {
          reason, total: S._headerlessCounts[reason], turnKey: String((turn && turn.key) || ''),
        });
      }
    } catch (_) {
      /* expected: diagnostic beacons are best-effort and must never affect rendering */
    }
  }/* @split-end s0202 */
/* @split-statement s0204 */

  function _summaryPreview(text) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > 110 ? value.slice(0, 110) + '…' : value;
  }/* @split-end s0204 */
/* @split-statement s0205 */

  function _wireSummaryToggle(row, header) {
    if (!row || !header) return;
    const setExpanded = (expanded) => {
      row.classList.toggle('expanded', !!expanded);
      header.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    };
    header.setAttribute('role', 'button');
    header.setAttribute('tabindex', '0');
    header.setAttribute('aria-expanded', row.classList.contains('expanded') ? 'true' : 'false'); row.__ctmOwnToggle = true; row.__ctmOwnKeyToggle = true; // This row owns BOTH its click toggle and its Enter/Space toggle (both live on its header), so the page's document-level review handlers in index.html must skip it.
    const toggle = () => setExpanded(!row.classList.contains('expanded'));
    header.addEventListener('click', toggle);
    header.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        toggle();
      }
    });
  }/* @split-end s0205 */
/* @split-statement s0206 */

  function _buildConversationSummaryRow(evt, time, opts) {
    opts = opts || {};
    const text = _conversationEventTextValue(evt);
    const row = document.createElement('div');
    row.className = 'review-msg ' + (opts.roleClass || 'system') + ' summary';
    if (evt?.data?.parentUuid) row.dataset.parentUuid = evt.data.parentUuid;
    if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.stampDom(row, 'summary', (evt && evt.data) || evt, text); // the Conversation summary host (`_wireSummaryToggle` puts role=button on its header, not the row)

    const header = document.createElement('div');
    header.className = 'msg-header';
    const role = document.createElement('span');
    role.className = 'msg-role';
    const chev = document.createElement('span');
    chev.className = 'thought-chevron';
    chev.textContent = '▶';
    role.appendChild(chev);
    const label = document.createElement('span');
    label.textContent = opts.label || 'System';
    role.appendChild(label);
    const previewText = _summaryPreview(text) || '(no details recorded)';
    const preview = document.createElement('span');
    preview.className = 'thought-preview';
    preview.textContent = previewText;
    role.appendChild(preview);
    header.appendChild(role);

    if (time) {
      const t = document.createElement('span');
      t.className = 'msg-time';
      t.textContent = time;
      header.appendChild(t);
    }
    row.appendChild(header);

    const body = document.createElement('div');
    body.className = 'msg-text';
    if (text) {
      body.innerHTML = S.MR.formatMsgText(P.browserPart1._messageTextForDisplay(text));
    } else {
      const empty = document.createElement('span');
      empty.className = 'msg-empty';
      empty.textContent = '(no details recorded)';
      body.appendChild(empty);
    }
    row.appendChild(body);
    _wireSummaryToggle(row, header);
    return row;
  }/* @split-end s0206 */
/* @split-statement s0208 */

	  function _conversationEventType(evt) {
	    let evType = S._ROLES.includes(evt && evt.type) ? evt.type : null;
	    if (!evType && S._ROLES.includes(evt && evt.data && evt.data.type)) evType = evt.data.type;
	    return evType;
	  }/* @split-end s0208 */
/* @split-statement s0209 */

	  function _conversationEventText(evt) {
	    return _conversationEventTextValue(evt);
	  }/* @split-end s0209 */
/* @split-statement s0219 */

	  function _isConversationToolActivityGroup(el) {
	    if (!el || !el.classList) return false;
	    return el.classList.contains('conv-tool-group') && el.classList.contains('tool-activity-group');
	  }/* @split-end s0219 */
/* @split-statement s0220 */

	  function _isConversationWarningGroup(el) {
	    if (!el || !el.classList) return false;
	    return el.classList.contains('conv-warning-group') && el.classList.contains('codex-warning-group');
	  }/* @split-end s0220 */
/* @split-statement s0221 */

	  function _isConversationSystemGroup(el) {
	    if (!el || !el.classList) return false;
	    return el.classList.contains('conv-system-group') && el.classList.contains('system-activity-group');
	  }/* @split-end s0221 */
/* @split-statement s0222 */

	  function _isConversationCombinedActivityGroup(el) {
	    if (!el || !el.classList) return false;
	    return el.classList.contains('conv-activity-group') && el.classList.contains('combined-activity-group');
	  }/* @split-end s0222 */
/* @split-statement s0223 */

	  function _isFoldableOperationalActivityGroup(el) {
	    return _isConversationCombinedActivityGroup(el) || _isConversationToolActivityGroup(el) || _isConversationSystemGroup(el);
	  }/* @split-end s0223 */
/* @split-statement s0224 */

	  function _setConversationActivityGroupLabel(group, text) {
	    if (!group || !group.querySelector) return;
	    const label = group.querySelector('.thought-group-label');
	    if (!label) return;
	    let target = label.querySelector('[data-activity-label]');
	    if (!target) {
	      target = Array.from(label.children || []).find((child) => {
	        if (!child || !child.classList) return false;
	        return !child.classList.contains('thought-chevron') && !child.classList.contains('thought-group-count');
	      });
	    }
	    if (!target && typeof document !== 'undefined') {
	      target = document.createElement('span');
	      target.setAttribute('data-activity-label', 'true');
	      const count = label.querySelector('.thought-group-count');
	      label.insertBefore(target, count || null);
	    }
	    if (target) {
	      target.setAttribute('data-activity-label', 'true');
	      target.textContent = text;
	    }
	  }/* @split-end s0224 */
/* @split-statement s0225 */

	  function _markConversationCombinedActivityGroup(group) {
	    if (!group || !group.classList) return group;
	    group.classList.add('conv-activity-group');
	    group.classList.add('combined-activity-group');
	    group.classList.add('tool-activity-group');
	    group.dataset.activityKind = 'combined';
	    _setConversationActivityGroupLabel(group, 'Activity');
	    return group;
	  }/* @split-end s0225 */
/* @split-statement s0227 */

	  function _nodeWithin(root, node) {
	    if (!root || !node) return false;
	    const el = node.nodeType === 1 ? node : node.parentNode;
	    return !!(el && root.contains(el));
	  }/* @split-end s0227 */
/* @split-statement s0234 */

	  function _wirePromptTurnHeader(turnEl, header) {
	    if (!turnEl || !header) return;
	    const toggle = (ev) => {
	      if ((turnEl.closest && turnEl.closest('.truncate-mode')) || S.MR.shouldIgnorePromptTurnHeaderToggle(ev, header)) return; // truncate mode: click picks the cut, never folds
	      S.MR.setPromptTurnExpanded(turnEl, !turnEl.classList.contains('expanded'));
	      // The owner's toggle is recorded, so a redraw never re-applies the default.
	      if (turnEl.__ctmTurnChoiceSessionId) S.MR.rememberPromptTurnChoice(turnEl, turnEl.classList.contains('expanded'), turnEl.__ctmTurnChoiceSessionId);
	    };
	    header.addEventListener('click', toggle);
	    header.addEventListener('keydown', (ev) => {
	      if (ev.key === 'Enter' || ev.key === ' ') {
	        ev.preventDefault();
	        toggle(ev);
	      }
	    });
	  }/* @split-end s0234 */
/* @split-statement s0235 */

	  function _looksLikeTurn(candidate) {
	    return !!(candidate && typeof candidate === 'object'
	      && Array.isArray(candidate.context) && Array.isArray(candidate.responses) && 'key' in candidate);
	  }/* @split-end s0235 */
/* @split-statement s0236 */

	  function _promptUnavailableEl(turn) {
	    const el = document.createElement('div');
	    el.className = 'prompt-turn-prompt-unavailable';
	    const ordinal = turn && Number.isFinite(Number(turn.ordinal)) && turn.ordinal !== null ? ' · #' + turn.ordinal : '';
	    el.textContent = S._PLACEHOLDER_TEXT.promptUnavailable + ordinal;
	    return el;
	  }/* @split-end s0236 */
/* @split-statement s0237 */

	  function _contextHeaderEl(turn) {
	    const el = document.createElement('div');
	    el.className = 'prompt-turn-prompt-unavailable prompt-turn-context-header';
	    const first = (turn._order || []).find(entry => entry.type === 'context' && !entry.record.inlineCompaction);
	    const label = first ? S.MR.contextNoteLabel(first.record) : '';
	    const ordinal = turn && Number.isFinite(Number(turn.ordinal)) && turn.ordinal !== null ? ' · #' + turn.ordinal : '';
	    el.textContent = 'Context' + (label ? ' · ' + label : '') + ordinal;
	    return el;
	  }/* @split-end s0237 */
/* @split-statement s0238 */

	  function _stampRowIdentity(el, record, turn) {
	    if (!el || !el.dataset || !record) return;
	    const id = String(record.stableKey || record.id || '').trim();
	    if (id && !el.dataset.messageId) el.dataset.messageId = id;
	    if (record.kind && !el.dataset.kind) el.dataset.kind = record.kind === 'assistant_final' && record.final === false ? 'assistant_progress' : record.kind;
	    const turnId = String((turn && turn.turnId) || record.turnId || '').trim();
	    if (turnId && !el.dataset.turnId) el.dataset.turnId = turnId;
	  }/* @split-end s0238 */
/* @split-statement s0240 */

	  // "Context compacted · <time>" divider with a collapsed markdown Summary disclosure. Used for a
	  // compaction turn (children moved into the section) and inline inside a human turn's body.
	  function _compactionBlock(record, className) {
	    const wrap = document.createElement('div');
	    if (className) wrap.className = className;
	    const at = Number(record && record.createdAtMs) || 0;
	    const divider = document.createElement('div');
	    divider.className = 'conversation-compaction-divider';
	    divider.setAttribute('role', 'separator');
	    divider.textContent = 'Context compacted' + (at ? ' · ' + new Date(at).toLocaleString() : '');
	    wrap.appendChild(divider);
	    if (record && record.text) {
	      const details = document.createElement('details');
	      details.className = 'conversation-compaction-summary';
	      // The compaction summary <details> is a disclosure host (kind `compact`).
	      if (typeof DisclosureState !== 'undefined' && DisclosureState) {
	        const dKey = DisclosureState.recordIdentity(record);
	        const dAlias = DisclosureState.recordAlias(record, record && record.text);
	        if (dKey || dAlias) {
	          details.setAttribute('data-disclosure-kind', 'compact');
	          if (dKey) details.setAttribute('data-disclosure-key', dKey);
	          if (dAlias) details.setAttribute('data-disclosure-alias', dAlias);
	        }
	      }
	      const summaryLabel = document.createElement('summary');
	      summaryLabel.textContent = 'Summary';
	      details.appendChild(summaryLabel);
	      const body = document.createElement('div');
	      body.className = 'conversation-compaction-summary-body msg-text';
	      const rendered = S.MR.formatMsgText(P.browserPart1._messageTextForDisplay(record.text));
	      body.innerHTML = (typeof DOMPurify !== 'undefined') ? DOMPurify.sanitize(rendered) : rendered;
	      details.appendChild(body);
	      if (record.truncated) {
	        const note = document.createElement('div');
	        note.className = 'conversation-compaction-truncated';
	        note.textContent = '(truncated)';
	        details.appendChild(note);
	      }
	      wrap.appendChild(details);
	    }
	    return wrap;
	  }/* @split-end s0240 */
/* @split-statement s0242 */

	  // DOM equivalent of _renderTurnBodyHtml — walks the turn's _order entries and appends one
	  // real DOM node per record (context/reasoning via the same HTML-string renderers as the
	  // Review path, hydrated with MR._cardElFromHtml; responses through
	  // MR.renderConversationEvent). Returns the number of children appended.
	  function _populateConversationTurnBody(body, turn, identityTurn) {
	    const entries = (typeof TurnActivityFold !== 'undefined' && TurnActivityFold.foldTurnActivity) ? TurnActivityFold.foldTurnActivity(P.browserPart2._turnOrderEntries(turn), { enabled: true }) : P.browserPart2._turnOrderEntries(turn); // The note tail folds into one strip; a member list (marked by the fold) passes through untouched, so the recursion below cannot re-fold it
	    let count = 0;
	    for (let i = 0; i < entries.length; i++) {
	      const entry = entries[i];
	      const record = entry.record || {};
	      const idx = record.msgIdx != null ? record.msgIdx : i;
	      let el = null;
	      if (entry.type === 'context' && record.inlineCompaction) {
	        el = _compactionBlock(record, 'conversation-compaction-inline');
	      } else if (entry.type === 'context') {
	        el = S.MR._cardElFromHtml(S.MR.renderContextNoteHtml(record, idx));
	      } else if (entry.type === 'reasoning') {
	        el = S.MR._cardElFromHtml(S.MR.renderReasoningRecordHtml(record, idx));
	      } else if (entry.type === 'notices') {
	        el = S.MR._cardElFromHtml(S.MR.renderNoticeHtml(record, idx));
	      } else if (entry.type === 'activity') { el = TurnActivityFold.createActivityStripEl(entry, (membersEl, members) => { _populateConversationTurnBody(membersEl, { _order: members }, identityTurn); }); } else if (entry.type === 'responses') { if (entry.latestReply) { const latestLabel = document.createElement('div'); latestLabel.className = 'turn-activity-latest-label'; latestLabel.textContent = 'Latest reply'; body.appendChild(latestLabel); } const role = record.role || record.type || 'assistant';
	        const evt = { type: 'stream-event', data: Object.assign({}, record, { type: role }), timestamp: record.timestamp };
	        el = S.MR.renderConversationEvent(evt);
	        // A merged answer carries every row key it folded; a live re-delivery of ONE of them must
	        // never replace the whole merged answer (Review live tail).
	        if (el && el.dataset && Array.isArray(record.stableKeys) && record.stableKeys.length > 1) {
	          el.dataset.stableKeys = record.stableKeys.join(' ');
	        }
	      }
	      // A renderer may return null, so appended nodes are NOT positionally
	      // aligned with the entries. Stamp the entry index so a caller zips by
	      // key: a skipped entry leaves no node, and no later node is mis-stamped.
	      if (el) {
	        el.dataset.turnEntry = String(i);
	        _stampRowIdentity(el, record, identityTurn || turn);
	        body.appendChild(el);
	        count += 1;
	      }
	    }
	    return count;
	  }/* @split-end s0242 */
/* @split-statement s0244 */

  // ── DOM builders ─────────────────────────────────────────────────────

  // One clipboard writer — CtmClientPlatform.copyText owns the async API then the
  // hidden-textarea execCommand fallback. Its { ok } result is folded back into this helper's promise
  // contract, so the caller's Copied / Copy failed feedback is unchanged.
  function _copyMessageText(text) {
    return CtmClientPlatform.copyText(text).then((result) => {
      if (result && result.ok) return result;
      throw new Error((result && result.error) || 'Copy command was rejected');
    });
  }/* @split-end s0244 */
/* @split-statement s0245 */

  function _makeHeader(roleText, timeText, copyText) {
    const header = document.createElement('div');
    header.className = 'msg-header';
    const role = document.createElement('span');
    role.className = 'msg-role';
    role.textContent = roleText;
    header.appendChild(role);
    if (copyText) {
      const copy = document.createElement('button');
      copy.className = 'msg-copy-btn';
      copy.type = 'button';
      copy.textContent = 'Copy';
      copy.title = 'Copy message as Markdown';
      copy.setAttribute('aria-label', 'Copy message as Markdown');
      copy.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        _copyMessageText(copyText).then(() => {
          copy.textContent = 'Copied';
          copy.classList.add('copied');
          const timer = setTimeout(() => {
            copy.textContent = 'Copy';
            copy.classList.remove('copied');
          }, 1600);
          if (timer && typeof timer.unref === 'function') timer.unref();
        }).catch(() => {
          copy.textContent = 'Copy failed';
          copy.classList.add('failed');
          const timer = setTimeout(() => {
            copy.textContent = 'Copy';
            copy.classList.remove('failed');
          }, 2000);
          if (timer && typeof timer.unref === 'function') timer.unref();
        });
      });
      header.appendChild(copy);
    }
    if (timeText) {
      const t = document.createElement('span');
      t.className = 'msg-time';
      t.textContent = timeText;
      header.appendChild(t);
    }
    return header;
  }/* @split-end s0245 */
C.parts.browserPart3 = { _splitMemdaErrorDetailsTail, _safeRemediationUrl, _renderMemdaErrorCard, _operationalAnchor, _operationalRole, _operationalEntry, _renderToolCallGroup, _isOperationalActivityGroup, _createWarningItemRow, _createSystemActivityItemRow, _isLowValueSystemSummary, _conversationContentToText, _conversationEventTextValue, _stripSystemReminderText, _isSystemOnlyUserEvent, _headerlessReason, _recordHeaderlessCard, _summaryPreview, _wireSummaryToggle, _buildConversationSummaryRow, _conversationEventType, _conversationEventText, _isConversationToolActivityGroup, _isConversationWarningGroup, _isConversationSystemGroup, _isConversationCombinedActivityGroup, _isFoldableOperationalActivityGroup, _setConversationActivityGroupLabel, _markConversationCombinedActivityGroup, _nodeWithin, _wirePromptTurnHeader, _looksLikeTurn, _promptUnavailableEl, _contextHeaderEl, _stampRowIdentity, _compactionBlock, _populateConversationTurnBody, _copyMessageText, _makeHeader };

})(globalThis.__MessageRendererCore);
