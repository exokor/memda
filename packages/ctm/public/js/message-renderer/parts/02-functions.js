// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0077 */

  // Per-turn token accounting from assistant message.usage metadata (captured
  // at parse time). The chip counts what the turn CONSUMED: input + output +
  // cache writes (cache reads shown in the breakdown title only).
  function _usageFromMessage(m) {
    const usage = m && m.metadata && typeof m.metadata === 'object' ? m.metadata.usage : null;
    return usage && typeof usage === 'object' ? usage : null;
  }/* @split-end s0077 */
/* @split-statement s0083 */

  function _peerNoteLabel(record) {
    const text = String(record && record.text || ''), meta = (record && record.metadata) || {};
    const named = /<cross-session-message\b[^>]*\bfrom-name="([^"]+)"/i.exec(text);
    if (named) return 'Message from ' + named[1];
    const from = String(meta.provenanceFrom || (/<agent-message\s+from="([^"]*)"/i.exec(text) || [])[1] || '');
    if (/<agent-message\b[^>]*>\s*\[Subagent hand-back\]/i.test(text)) return from ? 'Subagent report from ' + from : 'Subagent report';
    return from ? 'Message from teammate ' + from : 'Message from another session';
  }/* @split-end s0083 */
/* @split-statement s0084 */

  function _contextNoteFirstLine(text) {
    const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
    return lines[0] || '';
  }/* @split-end s0084 */
/* @split-statement s0085 */

  function _contextNoteTagText(text, tag) {
    const re = new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i');
    const m = re.exec(String(text || ''));
    return m ? m[1].trim() : '';
  }/* @split-end s0085 */
/* @split-statement s0092 */
  // The tri-state verifiedState (coding-run-controller.js
  // deriveVerifiedState) is the authority when present; the legacy boolean
  // `verified` is the fallback for payloads an older server still sends.
  // Returns '' only when NEITHER signal is present — never fabricates a
  // claim the data doesn't carry.
  function _csumVerifyBadge(s) {
    let state = s.verifiedState;
    if (state !== 'verified' && state !== 'not_applicable' && state !== 'unverified') {
      state = typeof s.verified === 'boolean' ? (s.verified ? 'verified' : 'unverified') : null;
    }
    if (!state) return '';
    const cls = state === 'verified' ? 'ok' : state === 'not_applicable' ? 'muted' : 'warn';
    const label = state === 'not_applicable' ? 'not applicable' : state;
    return '<span class="csum-verify ' + cls + '">' + escHtml(label) + '</span>';
  }/* @split-end s0092 */
/* @split-statement s0096 */

  function _toolCardTitle(meta) {
    switch (meta.kind) {
      case 'shell': return 'Shell';
      case 'patch': return 'Patch';
      case 'web_search': return 'Web search';
      default: return S.MR.prettifyToolName(meta.tool);
    }
  }/* @split-end s0096 */
/* @split-statement s0097 */

  function _toolCardPreview(meta) {
    if (meta.kind === 'shell') return _previewFromText(meta.command || '', 90);
    if (meta.kind === 'web_search') return _previewFromText(meta.query || '', 90);
    if (meta.kind === 'patch') return _previewFromText((meta.files || []).join(', ') || meta.filePath || '', 90);
    let args = String(meta.argsPreview || '');
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed === 'object') {
        const salient = parsed.command || parsed.file_path || parsed.filePath || parsed.pattern || parsed.path || parsed.url || parsed.query;
        if (salient != null) args = Array.isArray(salient) ? salient.join(' ') : String(salient);
      }
    } catch { /* keep raw */ }
    return _previewFromText(args, 90);
  }/* @split-end s0097 */
/* @split-statement s0098 */

  // Patch/tool text fallbacks carry a marker first line ("[Patch] a.js",
  // "[Tool result: Bash]") — the body shows the content after it.
  function _textAfterMarkerLine(text) {
    const s = String(text || '');
    if (!/^\[[^\]]*\]/.test(s)) return s;
    const nl = s.indexOf('\n');
    return nl === -1 ? '' : s.slice(nl + 1);
  }/* @split-end s0098 */
/* @split-statement s0099 */

  function _toolCardInputText(meta, m) {
    if (meta.kind === 'shell') return meta.command || '';
    if (meta.kind === 'web_search') return meta.query || '';
    if (meta.kind === 'patch') return _textAfterMarkerLine(m && m.text);
    let args = String(meta.argsPreview || '');
    if (!meta.truncated) {
      try { args = JSON.stringify(JSON.parse(args), null, 2); } catch { /* keep raw */ }
    }
    return args;
  }/* @split-end s0099 */
/* @split-statement s0100 */

  // Patch input body: real diff when the renderer is available (step: diff
  // renderer), <pre> fallback otherwise.
  function _toolCardInputHtml(meta, m) {
    if (meta.kind === 'patch' && typeof S.MR.renderPatchDiffHtml === 'function') {
      const diff = S.MR.renderPatchDiffHtml(meta, m);
      if (diff) return diff;
    }
    const input = _toolCardInputText(meta, m);
    if (!input) return '';
    return '<div class="tool-card-section tool-card-input">'
      + '<div class="tool-card-section-label">Input</div>'
      + '<pre><code>' + escHtml(input) + '</code></pre>'
      + (meta.truncated ? '<div class="msg-truncation-note">(truncated)</div>' : '')
      + '</div>';
  }/* @split-end s0100 */
/* @split-statement s0101 */

  function _toolResultStatus(resultMeta) {
    if (!resultMeta) return { status: 'pending', label: '' };
    const exitCode = Number(resultMeta.exitCode);
    const isError = resultMeta.isError === true || (Number.isFinite(exitCode) && exitCode !== 0);
    const parts = [];
    if (Number.isFinite(exitCode) && exitCode !== 0) parts.push('exit ' + exitCode);
    else if (isError) parts.push('error');
    const durationMs = Number(resultMeta.durationMs);
    if (Number.isFinite(durationMs) && durationMs > 0) {
      parts.push(durationMs >= 1000 ? 'took ' + (durationMs / 1000).toFixed(1) + ' s' : 'took ' + durationMs + ' ms');
    }
    return { status: isError ? 'error' : 'ok', label: parts.join(' · ') };
  }/* @split-end s0101 */
/* @split-statement s0102 */

  function _stepRoleLabel(meta, message) {
    if (message && (message.agentLabel || message.roleLabel)) return message.agentLabel || message.roleLabel;
    const provider = String(meta && meta.provider || '').toLowerCase();
    if (provider === 'codex' || provider === 'openai') return 'Codex';
    if (provider === 'claude' || provider === 'anthropic') return 'Claude';
    if (provider === 'memda' || provider === 'memda') return 'Memda';
    return 'Work';
  }/* @split-end s0102 */
/* @split-statement s0103 */

  function _toolResultOutputHtml(resultMsg) {
    if (!resultMsg) return '';
    const meta = S.MR.messageMeta(resultMsg) || {};
    const output = _textAfterMarkerLine(resultMsg.text);
    if (typeof S.MR.renderStructuredPatchHtml === 'function' && Array.isArray(meta.structuredPatch) && meta.structuredPatch.length) {
      const diff = S.MR.renderStructuredPatchHtml(meta);
      if (diff) {
        return '<div class="tool-card-section tool-card-output">'
          + '<div class="tool-card-section-label">Result</div>' + diff
          + (meta.truncated ? '<div class="msg-truncation-note">(truncated)</div>' : '')
          + '</div>';
      }
    }
    if (!output) return '';
    return '<div class="tool-card-section tool-card-output">'
      + '<div class="tool-card-section-label">Output</div>'
      + '<pre><code>' + escHtml(output) + '</code></pre>'
      + (meta.truncated ? '<div class="msg-truncation-note">(truncated)</div>' : '')
      + '</div>';
  }/* @split-end s0103 */
/* @split-statement s0105 */

  // ------------------------------------------------------------------
  // Memda chat fold: the Memda chat renderer feeds tool activity as a "tc"
  // object (from its WS progress protocol — {id,name/tool,args/input,status,
  // output/result/error,duration_ms}). These adapt a tc to the call/result
  // message pair MR.renderToolCardHtml consumes, so the Memda chat tab renders
  // tool cards through the exact same primitive as the Conversation tab.
  // ------------------------------------------------------------------
  // apply_patch tools carry "*** Begin Patch" grammar in their args — pull it out
  // so the card can render a real diff table (MR's patch kind) instead of a raw
  // JSON dump, matching the Conversation tab. Returns '' for anything else.
  function _memdaToolPatchText(tool, args) {
    if (String(tool || '').toLowerCase() !== 'apply_patch') return '';
    let pt = '';
    if (typeof args === 'string') pt = args;
    else if (args && typeof args === 'object') pt = args.patch_text || args.patch || args.input || '';
    pt = String(pt || '');
    return /\*\*\* Begin Patch/.test(pt) ? pt : '';
  }/* @split-end s0105 */
/* @split-statement s0122 */

  // ------------------------------------------------------------------
  // Message classification (was index.html classifyMessage).
  // ------------------------------------------------------------------
  // For kind-carrying rows this is a styling choice over already-known
  // fields (never classification) — context_note items whose provenance is
  // subagent/peer/task_notification get the subagent-prompt card look.
  // Kind-less legacy rows fall back to the old metadata-sniffing check.
  function _isSubagentPromptMessage(m) {
    if (m && m.kind) {
      return m.kind === 'context_note' && ['subagent', 'peer', 'task_notification'].includes(m.provenance);
    }
    const metadata = m && m.metadata && typeof m.metadata === 'object' ? m.metadata : {};
    return !!(m && m.role === 'system' && metadata.sourceKind === 'subagent' && metadata.originalRole === 'user');
  }/* @split-end s0122 */
/* @split-statement s0126 */

  function _toolNamesFromText(text) {
    const names = [];
    for (const m of String(text || '').matchAll(S._TOOL_TOKEN_RE)) {
      const name = (m[1] || '').trim();
      if (name) names.push(name);
    }
    return names;
  }/* @split-end s0126 */
/* @split-statement s0127 */

  function _summarizeNames(names, max = 4) {
    const counts = new Map();
    for (const raw of names || []) {
      const name = String(raw || '').trim();
      if (!name) continue;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    const parts = Array.from(counts.entries()).map(([name, count]) => count > 1 ? `${name} x${count}` : name);
    if (parts.length <= max) return parts.join(' · ');
    return parts.slice(0, max).join(' · ') + ` · +${parts.length - max}`;
  }/* @split-end s0127 */
/* @split-statement s0128 */

	  function _previewFromText(text, max = 90) {
	    const s = String(text || '').replace(/\n/g, ' ').trim();
	    return s.length > max ? s.slice(0, max) + '…' : s;
	  }/* @split-end s0128 */
/* @split-statement s0129 */

	  function _stripToolTokens(text) {
	    return String(text || '').replace(/\[Tool(?: result)?:\s*[^\]]+\]/g, '').trim();
	  }/* @split-end s0129 */
/* @split-statement s0130 */

	  // A record starts a turn when it is a durable human prompt
	  // (kind='user_prompt' & provenance='human'), or — for kind-less
	  // live-tail events, which may arrive before ingest has typed them —
	  // when the existing text tiers classify it as a genuine prompt/command.
	  // This is the ONLY place text tiers decide "is this a prompt".
	  function _isTurnStartRecord(record) {
	    if (!record) return false;
	    if (record.kind) return record.kind === 'user_prompt' && record.provenance === 'human';
	    const text = String(record.text || '').trim();
	    if (!text) return false;
	    const stripped = _stripToolTokens(text);
	    const isToolOnly = stripped.length === 0 && /\[Tool: /.test(text);
	    const msgType = S.MR.classifyMessage(record, stripped, isToolOnly);
	    // A subagent-prompt (role 'system', styled as a non-user turn opener)
	    // starts a turn even though its role isn't 'user' — checked BEFORE the
	    // role gate below, matching the pre-buildTurns _isPromptItem order.
	    if (msgType === 'subagent-prompt') return true;
	    if (record.role !== 'user') return false;
	    return msgType === 'key' || msgType === 'command';
	  }/* @split-end s0130 */
/* @split-statement s0131 */

	  function _turnBucketFor(record) {
	    switch (record && record.kind) {
	      case 'context_note': return 'context';
	      // A compaction summary is machine context, not the agent's answer. Bucket it with the context
	      // notes so the turn fold can never pick it as the latest reply, and so it renders through
	      // the "Compacted context" meta card — exactly like the v4 path's inline-compaction note
	      // (_turnFromRecord above).
	      case 'assistant_context_summary':
	      case 'compact_summary': return 'context';
	      case 'assistant_reasoning':
	      case 'reasoning_hidden': return 'reasoning';
	      default: return 'responses';
	    }
	  }/* @split-end s0131 */
/* @split-statement s0132 */

	  // djb2-style string hash — mirrors stream-view.js's _ctmStreamViewStringHash
	  // (no cross-file import mechanism exists between the two files).
	  function _cheapStrHash(str) {
	    const s = String(str == null ? '' : str);
	    let hash = 0;
	    for (let i = 0; i < s.length; i++) hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
	    return Math.abs(hash);
	  }/* @split-end s0132 */
/* @split-statement s0133 */

	  // A kind-less/legacy record has no turnId. MR.createConversationTurn's
	  // single-record buildTurns call (the live/dual-mode DOM path) starts a
	  // fresh `order` counter on EVERY call, so an index-based fallback (e.g.
	  // 'seq0') would collide across every such call and make window
	  // reconciliation (_conversationTopLevelKey → data-turn-key) treat every
	  // live-appended prompt turn as the SAME node. Derive a content-stable id
	  // instead: same record → same key, always, and distinct records almost
	  // certainly differ by ids/parentUuid/timestamp/text.
	  function _fallbackTurnId(record, orderLength) {
	    if (record.stableKey) return record.stableKey;
	    if (record.recordKey) return record.recordKey;
	    if (record.ids && record.ids.messageId) return String(record.ids.messageId);
	    if (record.id) return String(record.id);
	    if (record.parentUuid) return 'parent:' + record.parentUuid;
	    return 'text:' + String(record.timestamp || '') + ':' + _cheapStrHash(String(record.text || '')) + ':' + orderLength;
	  }/* @split-end s0133 */
/* @split-statement s0134 */

	  function _newTurn(key, type) {
	    return {
	      key, type, prompt: null,
	      context: [], responses: [], reasoning: [], notices: [],
	      status: null, noRecordReason: null,
	      _order: [],
	    };
	  }/* @split-end s0134 */
/* @split-statement s0135 */

	  // ── Contract-v4 TurnRecord -> Turn ─────────────────────────────────────
	  // A TurnRecord is {turnId, ordinal, kind:'human'|'compaction'|'setup', prompt?, entries[],
	  // elided?, generating?}. The Turn keeps the shape the DOM/string renderers consume
	  // (prompt/context/reasoning/responses + _order) plus the record's own identity. Consecutive
	  // `answer` entries are chunks of ONE answer (the server chunks a long run at 64 rows / 32 KiB)
	  // and become ONE response record, so the body has no seam and no per-chunk header.
	  function _isTurnRecord(candidate) {
	    return !!(candidate && typeof candidate === 'object' && candidate.turnId && Array.isArray(candidate.entries));
	  }/* @split-end s0135 */
/* @split-statement s0136 */

	  function _isoFromMs(ms) {
	    const value = Number(ms);
	    return Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : '';
	  }/* @split-end s0136 */
/* @split-statement s0137 */

	  function _entryRecordBase(entry, turnId, role, kind) {
	    const key = entry.stableKey || ((entry.stableKeys || [])[0]) || (turnId + ':' + kind + ':' + entry.createdAtMs);
	    return {
	      role, kind, turnId, id: key, stableKey: key, recordKey: 'row:' + key,
	      text: String(entry.text == null ? '' : entry.text),
	      timestamp: _isoFromMs(entry.createdAtMs), createdAtMs: Number(entry.createdAtMs) || 0,
	    };
	  }/* @split-end s0137 */
/* @split-statement s0138 */

	  function _turnFromRecord(rec) {
	    const isSetup = rec.kind === 'setup';
	    const turn = _newTurn('turn:' + rec.turnId, isSetup ? 'setup' : 'turn');
	    turn.v4 = true;
	    turn.turnId = rec.turnId;
	    turn.ordinal = Number.isFinite(Number(rec.ordinal)) ? Number(rec.ordinal) : null;
	    turn.kind = rec.kind || 'human';
	    turn.startedAtMs = Number(rec.startedAtMs) || 0;
	    turn.endedAtMs = Number(rec.endedAtMs) || 0;
	    turn.generating = rec.generating === true;
	    turn.provisional = rec.provisional === true;
	    turn.elided = rec.elided && Number(rec.elided.count) > 0 ? rec.elided : null;
	    turn.hiddenReasoningCount = Number(rec.hiddenReasoningCount) || 0;
	    turn.entryCount = rec.entries.length + (turn.elided ? Number(turn.elided.count) : 0);
	    turn.summary = null;
	    if (rec.prompt) {
	      const key = rec.prompt.stableKey || (rec.turnId + ':prompt');
	      turn.prompt = {
	        role: 'user', kind: 'user_prompt', provenance: rec.prompt.provenance || 'human', turnId: rec.turnId,
	        id: key, stableKey: key, recordKey: 'row:' + key, text: String(rec.prompt.text == null ? '' : rec.prompt.text),
	        timestamp: _isoFromMs(rec.prompt.createdAtMs), createdAtMs: Number(rec.prompt.createdAtMs) || 0, ...(Array.isArray(rec.prompt.image_refs) && rec.prompt.image_refs.length ? { image_refs: rec.prompt.image_refs } : null), ...(rec.prompt.automation && typeof rec.prompt.automation === 'object' ? { automation: rec.prompt.automation } : null),
	      };
	    }
	    const push = (bucket, record) => { turn[bucket].push(record); turn._order.push({ type: bucket, record }); };
	    let run = null;
	    const flush = () => { if (run) { push('responses', run); run = null; } };
	    for (const entry of rec.entries) {
	      if (!entry) continue;
	      if (entry.kind === 'answer') {
	        turn.hiddenReasoningCount += Number(entry.hiddenReasoningCount) || 0;
	        if (run) {
	          run.text = run.text && entry.text ? run.text + '\n\n' + entry.text : (run.text || String(entry.text || ''));
	          run.stableKeys = run.stableKeys.concat(entry.stableKeys || []);
	          run.final = entry.final === true;
	          continue;
	        }
	        run = _entryRecordBase(entry, rec.turnId, 'assistant', 'assistant_final');
	        run.stableKeys = (entry.stableKeys || []).slice();
	        run.final = entry.final === true;
	        run.model = entry.model || '';
	        continue;
	      }
	      flush();
	      if (entry.kind === 'assistant_reasoning') {
	        push('reasoning', _entryRecordBase(entry, rec.turnId, 'assistant', 'assistant_reasoning'));
	      } else if (entry.kind === 'assistant_context_summary') {
	        const summary = _entryRecordBase(entry, rec.turnId, 'assistant', 'assistant_context_summary');
	        summary.truncated = entry.truncated === true;
	        if (turn.kind === 'compaction') {
	          if (turn.summary) {
	            turn.summary.text = turn.summary.text + '\n\n' + summary.text;
	            turn.summary.truncated = turn.summary.truncated || summary.truncated;
	          } else turn.summary = summary;
	        } else {
	          // A summary outside a compaction turn is never lost.
	          // An automatic compaction inside a human turn renders in place as an inline divider.
	          const note = _entryRecordBase(entry, rec.turnId, 'user', 'context_note');
	          note.provenance = 'compaction';
	          note.inlineCompaction = true;
	          note.truncated = summary.truncated;
	          push('context', note);
	        }
	      } else if (entry.kind === 'context_note') {
	        const note = _entryRecordBase(entry, rec.turnId, 'user', 'context_note');
	        note.provenance = entry.provenance || '';
	        push('context', note);
	      } else if (entry.kind === 'notice') {
	        // A failed / stopped / blocked Memda turn's terminal notice: never elided, never collapsed.
	        const notice = _entryRecordBase(entry, rec.turnId, 'system', 'notice');
	        notice.status = String(entry.status || '');
	        push('notices', notice);
	      }
	    }
	    flush();
	    return turn;
	  }/* @split-end s0138 */
/* @split-statement s0139 */

	  function _buildTurnsFromRecords(records, ctx) {
	    const turns = records.map(_turnFromRecord);
	    for (const turn of turns) S.MR.recomputeTurnStatus(turn, ctx); if (typeof SessionUpdateRuns !== 'undefined' && SessionUpdateRuns.annotateSessionUpdateRuns) SessionUpdateRuns.annotateSessionUpdateRuns(turns);
	    return turns;
	  }/* @split-end s0139 */
/* @split-statement s0145 */

	  function _turnOrderEntries(turn) {
	    if (turn._order && turn._order.length) return turn._order;
	    return [].concat(
	      (turn.context || []).map(record => ({ type: 'context', record })),
	      (turn.reasoning || []).map(record => ({ type: 'reasoning', record })),
	      (turn.responses || []).map(record => ({ type: 'responses', record })));
	  }/* @split-end s0145 */
/* @split-statement s0160 */

  function _turnBadgesHtml(turn) {
	    const badges = [];
	    if (turn.type !== 'setup') {
	      if (turn.status === 'running') {
	        badges.push('<span class="prompt-turn-badge prompt-turn-status running">Running</span>');
	      } else if (turn.status === 'unanswered') {
	        badges.push('<span class="prompt-turn-badge">No response yet</span>');
	      } else if (turn.status === 'no_record') {
	        const reasonText = S._NO_RECORD_REASON_TEXT[turn.noRecordReason] || S._NO_RECORD_REASON_TEXT.provider_dropped;
	        badges.push('<span class="prompt-turn-badge" title="' + escHtml(reasonText) + '">No response recorded</span>');
	      }
	    }
	    const facts = S.MR.turnBadges(turn);
	    // Every fact pill says what it counts in
	    // its title and accessible name; the visible text is unchanged (this builder is shared with the
	    // phone). role="img" is what makes aria-label a valid name on a span.
	    const said = (label) => ' role="img" title="' + escHtml(label) + '" aria-label="' + escHtml(label) + '"';
	    if (facts.duration) badges.push('<span class="prompt-turn-badge prompt-turn-duration"' + said('Agent worked ' + facts.duration + ' on this turn') + '>' + escHtml(facts.duration) + '</span>');
	    if (facts.details) badges.push('<span class="prompt-turn-badge"' + said(facts.details + ' context note' + (facts.details === 1 ? '' : 's') + ' in this turn (session messages and CTM updates)') + '>' + facts.details + ' detail' + (facts.details === 1 ? '' : 's') + '</span>');
	    if (facts.thinking || facts.hidden) {
	      const count = facts.thinking ? String(facts.thinking) : '';
	      const hiddenText = facts.hidden ? '(' + facts.hidden + ' hidden)' : '';
	      const countText = [count, hiddenText].filter(Boolean).join(' ');
	      const blocks = (n) => n + ' thinking block' + (n === 1 ? '' : 's');
	      const thinkingLabel = (facts.thinking ? blocks(facts.thinking) + (facts.hidden ? ', plus ' + facts.hidden + ' hidden by the model' : '') : blocks(facts.hidden) + ' hidden by the model')
	        + (facts.thinking ? ' (expand the turn to read them)' : '');
	      badges.push('<span class="prompt-turn-badge thinking-badge"' + said(thinkingLabel) + '>Thinking' + (countText ? ' <span class="prompt-turn-badge-count">' + escHtml(countText) + '</span>' : '') + '</span>');
	    }
	    return badges.join('');
	  }/* @split-end s0160 */
/* @split-statement s0161 */

	  function _turnPromptMsgType(record) {
	    if (record.kind === 'user_prompt') return 'key';
	    const stripped = _stripToolTokens(String(record.text || ''));
	    return S.MR.classifyMessage(record, stripped, false);
	  }/* @split-end s0161 */
/* @split-statement s0162 */

	  function _renderTurnPromptBlock(record) {
	    const m = record || {};
	    const time = m.timestamp ? new Date(m.timestamp).toLocaleString() : '';
	    const msgType = _turnPromptMsgType(m);
	    const cmd = msgType === 'command' ? S.MR.parseCommandInvocation(m.text) : null;
	    const isSubagentPrompt = msgType === 'subagent-prompt';
	    const displayText = cmd ? (cmd.args || '') : (m.text || '');
	    const attachmentHtml = P.browserPart1._appendReviewAttachmentsHtml(Object.assign({}, m, { text: displayText }));
	    const bodyHtml = cmd
	      ? P.browserPart1._formatDisplayTextHtml(displayText, attachmentHtml ? '<span class="msg-empty">(image attachment)</span>' : '<span class="msg-empty">(no arguments)</span>')
	      : P.browserPart1._formatDisplayTextHtml(displayText, attachmentHtml ? '<span class="msg-empty">(image attachment)</span>' : '');
	    const badge = cmd ? '<span class="msg-cmd-badge" title="Slash command">/' + escHtml(cmd.name) + '</span>' : '';
	    const parentUuid = m.parentUuid ? ' data-parent-uuid="' + escHtml(m.parentUuid) + '"' : '';
	    const roleClass = isSubagentPrompt ? 'subagent-prompt' : 'user';
	    const roleLabel = isSubagentPrompt ? (m.agentLabel || m.roleLabel || 'Subagent prompt') : 'You';
	    // Truncation identity, NOT decoration. index.html's selectTruncatePoint
	    // POSTs the cut point to /api/session/truncate, which resolves it against
	    // the FULL JSONL timeline. A v2 page record's `msgIdx` is a SESSION
	    // ORDINAL over the durable store, and the store synthesizes rows the JSONL
	    // has no line for (reasoning_hidden, progress) and drops
	    // rows it does have (tool results, image echoes) — so the two sequences can
	    // never line up and an ordinal alone always mis-cuts. server.js resolves a
	    // v2 record by IDENTITY instead (_truncateTargetIndexForStableKey:
	    // stableKey -> provider_message_digest -> the JSONL message whose uuid
	    // hashes to it), so the card has to carry the stableKey. data-msg-idx stays
	    // for kind-less/legacy records, which have no store row to be identified by.
	    const stableKeyAttr = m.stableKey ? ' data-stable-key="' + escHtml(String(m.stableKey)) + '"' : '';
	    return '<div class="review-msg ' + roleClass + ' key-msg prompt-turn-prompt"' + parentUuid + '>'
	      + '<div class="msg-header">'
	      + '<span class="msg-role">' + escHtml(roleLabel) + '</span>'
	      + badge
	      + '<span class="msg-time">' + escHtml(time) + '</span>'
	      + '</div>'
	      + '<div class="msg-text" data-msg-idx="' + escHtml(String(m.msgIdx != null ? m.msgIdx : 0)) + '"' + stableKeyAttr + '>' + bodyHtml + '</div>'
	      + attachmentHtml
	      + '</div>';
	  }/* @split-end s0162 */
/* @split-statement s0163 */

	  // Context/reasoning/activity items each render as their own standalone
	  // card at their true chronological position; contiguous runs of
	  // response records are batched through the existing
	  // groupMessages/renderGroups pipeline so tool-call/result pairing and
	  // self-thought folding are unchanged from the pre-Turn pipeline.
	  // Every card's data-msg-idx is the record's own
	  // page-array position (record.msgIdx, stamped by buildTurns) — never a
	  // per-turn or per-response-run counter that restarts at 0.
	  function _renderTurnBodyHtml(turn) {
	    const entries = (typeof TurnActivityFold !== 'undefined' && TurnActivityFold.foldTurnActivity) ? TurnActivityFold.foldTurnActivity(_turnOrderEntries(turn), { enabled: true }) : _turnOrderEntries(turn); // The note tail folds into one strip; a member list (marked by the fold) passes through untouched, so the recursion below cannot re-fold it
	    const html = [];
	    let i = 0;
	    while (i < entries.length) {
	      const entry = entries[i];
	      const idx = entry.record && entry.record.msgIdx != null ? entry.record.msgIdx : i;
	      if (entry.type === 'context') { // A compacted-context row keeps its v1 metadata (lib/session-messages-projection.js), so it renders as the "Compacted context" divider rather than a generic context note
	        const ctxMeta = entry.record ? S.MR.messageMeta(entry.record) : null;
	        html.push(ctxMeta && ctxMeta.kind === 'compact_summary'
	          ? S.MR.renderCompactSummaryHtml(entry.record, idx, ctxMeta)
	          : S.MR.renderContextNoteHtml(entry.record, idx));
	        i += 1; continue;
	      }
	      if (entry.type === 'reasoning') { html.push(S.MR.renderReasoningRecordHtml(entry.record, idx)); i += 1; continue; }
	      if (entry.type === 'notices') { html.push(S.MR.renderNoticeHtml(entry.record, idx)); i += 1; continue; } if (entry.type === 'activity') { html.push(TurnActivityFold.renderActivityStripHtml(entry, members => _renderTurnBodyHtml({ _order: members }))); i += 1; continue; } // The folded tail is ONE strip; its members render through this same walker (a marked member list is never re-folded)
	      const run = []; if (entry.latestReply) html.push('<div class="turn-activity-latest-label">Latest reply</div>'); // The kept-out latest reply keeps its own label
	      while (i < entries.length && entries[i].type === 'responses') {
	        const r = entries[i].record;
	        run.push(Object.assign({}, r, { _reviewIdx: r.msgIdx != null ? r.msgIdx : i }));
	        i += 1;
	      }
	      html.push(S.MR.renderGroups(S.MR.groupMessages(run)));
	    }
	    return html.join('');
	  }/* @split-end s0163 */
C.parts.browserPart2 = { _usageFromMessage, _peerNoteLabel, _contextNoteFirstLine, _contextNoteTagText, _csumVerifyBadge, _toolCardTitle, _toolCardPreview, _textAfterMarkerLine, _toolCardInputText, _toolCardInputHtml, _toolResultStatus, _stepRoleLabel, _toolResultOutputHtml, _memdaToolPatchText, _isSubagentPromptMessage, _toolNamesFromText, _summarizeNames, _previewFromText, _stripToolTokens, _isTurnStartRecord, _turnBucketFor, _cheapStrHash, _fallbackTurnId, _newTurn, _isTurnRecord, _isoFromMs, _entryRecordBase, _turnFromRecord, _buildTurnsFromRecords, _turnOrderEntries, _turnBadgesHtml, _turnPromptMsgType, _renderTurnPromptBlock, _renderTurnBodyHtml };

})(globalThis.__MessageRendererCore);
