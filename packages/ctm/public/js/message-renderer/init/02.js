// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0072 */

  // Kinds the v1 schema emits. A kind outside this set is format drift —
  // rendered as an inspectable raw-JSON card, never silently dropped.
  /* @split-declaration s0072 */ S._KNOWN_META_KINDS = new Set([
    'reasoning', 'tool_call', 'tool_result', 'shell', 'patch',
    'web_search', 'compact_boundary', 'compact_summary', 'routing_workflow',
  ]);/* @split-end s0072 */
/* @split-statement s0073 */

  // Build the HTML-string card for a structured message, or '' when the kind
  // has no card yet (it then falls through to the legacy text pipeline).
  // BOTH render paths use this — renderReviewMsg returns the string and
  // renderConversationEvent hydrates the same string via _cardElFromHtml —
  // so Review/Conversation parity holds by construction.
  S.MR.renderMetaCardHtml = function (m, i) {
    const meta = S.MR.messageMeta(m);
    if (!meta) return '';
    if (meta.kind === 'unknown' || !S._KNOWN_META_KINDS.has(meta.kind)) {
      return S.MR.renderUnknownKindHtml(m, i, meta);
    }
    if (S._TOOL_CARD_KINDS.has(meta.kind)) return S.MR.renderToolCardHtml(m, null, i);
    if (meta.kind === 'tool_result') return S.MR.renderToolCardHtml(null, m, i);
    if (meta.kind === 'reasoning') return S.MR.renderThinkingHtml(m, i, meta);
    if (meta.kind === 'compact_boundary') return S.MR.renderCompactBoundaryHtml(m, i, meta);
    if (meta.kind === 'compact_summary') return S.MR.renderCompactSummaryHtml(m, i, meta);
    if (meta.kind === 'routing_workflow') return S.MR.renderWorkflowCardHtml(m, i, meta);
    return '';
  };/* @split-end s0073 */
/* @split-statement s0074 */

  S.MR.renderWorkflowCardHtml = function (m, i, meta) {
    const run = meta.run || {};
    const runId = String(run.run_id || meta.runId || '');
    const status = String(run.status || meta.status || 'running');
    const waiting = String(run.waiting_for || '');
    const active = !['succeeded', 'failed', 'partial', 'cancelled'].includes(status);
    const nodes = Array.isArray(run.nodes) ? run.nodes : [];
    const rows = nodes.map((node) => {
      const controls = active && String(run.current_node || '') === String(node.node_id || '')
        ? '<span><button type="button" onclick="MD._workflowRunAction(\'' + escHtml(runId) + '\',\'retry\',\'' + escHtml(node.node_id || '') + '\')">Retry</button>'
          + '<button type="button" onclick="MD._workflowRunAction(\'' + escHtml(runId) + '\',\'skip\',\'' + escHtml(node.node_id || '') + '\')">Skip</button></span>' : '<span></span>';
      return '<li class="md-workflow-node"><span>' + escHtml(node.node_id || '') + '</span>'
        + '<span>' + escHtml(node.model_id || 'pending') + '</span><span>' + escHtml(node.status || '') + '</span>' + controls + '</li>';
    }).join('');
    let decisions = '';
    if (waiting === 'pin-consent') decisions = '<button type="button" onclick="MD._workflowRunAction(\'' + escHtml(runId) + '\',\'decide\',null,\'pin-consent\',\'keep-pin\')">Keep session model</button><button type="button" onclick="MD._workflowRunAction(\'' + escHtml(runId) + '\',\'decide\',null,\'pin-consent\',\'use-workflow\')">Use workflow models</button>';
    else if (waiting) decisions = '<button type="button" onclick="MD._workflowRunAction(\'' + escHtml(runId) + '\',\'decide\',null,\'' + escHtml(waiting) + '\',\'approve\')">Approve</button><button type="button" onclick="MD._workflowRunAction(\'' + escHtml(runId) + '\',\'decide\',null,\'' + escHtml(waiting) + '\',\'decline\')">Decline</button>';
    return '<section class="review-msg md-workflow-card" data-msg-idx="' + escHtml(String(i)) + '" data-workflow-run="' + escHtml(runId) + '">'
      + '<div class="msg-header"><span class="msg-role">Workflow · ' + escHtml(meta.workflowName || run.workflow_id || '') + '</span>'
      + '<span class="msg-time">' + escHtml(status.replace(/_/g, ' ')) + '</span></div>'
      + '<div class="msg-text"><ol>' + (rows || '<li>Preparing workflow steps...</li>') + '</ol>'
      + '<div class="md-workflow-actions">' + decisions + '<button type="button" onclick="MD._workflowRunAction(\'' + escHtml(runId) + '\',\'refresh\')">Refresh</button>'
      + (active ? '<button type="button" onclick="MD._workflowRunAction(\'' + escHtml(runId) + '\',\'abort\')">Abort</button>' : '')
      + '</div></div></section>';
  };/* @split-end s0074 */
/* @split-statement s0076 */
  S.MR._fmtTokens = P.browserPart1._fmtTokens;/* @split-end s0076 */
/* @split-statement s0078 */
  S.MR.usageTokensTotal = function (usage) {
    if (!usage || typeof usage !== 'object') return 0;
    return (Number(usage.input_tokens) || 0)
      + (Number(usage.output_tokens) || 0)
      + (Number(usage.cache_creation_input_tokens) || 0);
  };/* @split-end s0078 */
/* @split-statement s0079 */
  S.MR.usageTitle = function (usage) {
    if (!usage || typeof usage !== 'object') return '';
    const parts = [];
    if (usage.input_tokens) parts.push('in ' + P.browserPart1._fmtTokens(usage.input_tokens));
    if (usage.output_tokens) parts.push('out ' + P.browserPart1._fmtTokens(usage.output_tokens));
    if (usage.cache_creation_input_tokens) parts.push('cache write ' + P.browserPart1._fmtTokens(usage.cache_creation_input_tokens));
    if (usage.cache_read_input_tokens) parts.push('cache read ' + P.browserPart1._fmtTokens(usage.cache_read_input_tokens));
    return parts.join(' · ');
  };/* @split-end s0079 */
/* @split-statement s0080 */
  S.MR._usageFromMessage = P.browserPart2._usageFromMessage;/* @split-end s0080 */
/* @split-statement s0081 */

  S.MR.renderThinkingHtml = function (m, i, meta) {
    const time = m.timestamp ? new Date(m.timestamp).toLocaleString() : '';
    if (meta.encrypted) {
      const label = meta.encryptedLabel || '(encrypted by the provider)';
      return '<div class="review-msg thinking-block encrypted" data-step-kind="reasoning" data-step-role="'
        + escHtml(P.browserPart2._stepRoleLabel(meta, m)) + '" data-step-start-at="'
        + escHtml(m.timestamp || '') + '" data-msg-idx="' + escHtml(String(i)) + '">'
        + '<div class="msg-header">'
        + '<span class="msg-role">Thinking</span>'
        + '<span class="thought-preview">' + escHtml(label) + '</span>'
        + '<span class="msg-time">' + escHtml(time) + '</span>'
        + '</div>'
        + '</div>';
    }
    const body = P.browserPart2._textAfterMarkerLine(m.text);
    const firstLine = body.split('\n').find(l => l.trim()) || '';
    return '<div class="review-msg thinking-block" data-step-kind="reasoning" data-step-role="'
      + escHtml(P.browserPart2._stepRoleLabel(meta, m)) + '" data-step-start-at="'
      + escHtml(m.timestamp || '') + '"' + S.MR.rawJsonAttrHtml(m, meta)
      // The thinking block is a disclosure host too — identity from the record.
      + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('thought', m, body) : '')
      + ' onclick="if(!MR.hasTextSelectionInside||!MR.hasTextSelectionInside(this)){this.classList.toggle(\'expanded\')}"'
      + ' onkeydown="' + P.browserPart1._toggleOnKeydownHandler() + '" role="button" tabindex="0" data-msg-idx="' + escHtml(String(i)) + '">'
      + '<div class="msg-header">'
      + '<span class="msg-role"><span class="thought-chevron">▶</span>Thinking</span>'
      + '<span class="thought-preview">' + escHtml(P.browserPart2._previewFromText(firstLine, 90)) + '</span>'
      + S.MR.rawJsonButtonHtml()
      + '<span class="msg-time">' + escHtml(time) + '</span>'
      + '</div>'
      + '<div class="msg-text" onclick="event.stopPropagation()">' + S.MR.formatMsgText(body) + '</div>'
      + (meta.truncated ? '<div class="msg-truncation-note">(truncated)</div>' : '')
      + '</div>';
  };/* @split-end s0081 */
/* @split-statement s0082 */

  // One collapsed "Thinking" pill per assistant_reasoning record
  // (consecutive records never merge text); reasoning_hidden renders the same
  // inert encrypted-style variant with the same copy and no expand affordance.
  S.MR.renderReasoningRecordHtml = function (record, i) {
    if (record && record.kind === 'reasoning_hidden') {
      return S.MR.renderThinkingHtml(record, i, { encrypted: true, encryptedLabel: 'Reasoning hidden by the model' });
    }
    return S.MR.renderThinkingHtml(record, i, {});
  };/* @split-end s0082 */
/* @split-statement s0086 */

  // Context_note items are stored, typed and nested — never rendered
  // as the human's own words. The label is presentation over an already-known
  // field (provenance), never a text-classification decision.
  S.MR.contextNoteLabel = function (record) {
    const text = String(record && record.text || '');
    const provenance = record && record.provenance;
    // Truthful notification labels: one task-notification envelope carries three
    // producers, and only the last is a subagent —
    //   · Stop-hook feedback: the summary text, no other tag;
    //   · a background task (bg Bash / MCP / Monitor): task-id + status + summary;
    //   · a subagent completion: the same two tags, told apart by the id family
    //     (agents are "a" + hex, background tasks "b"/"k"; census + evidence in
    //     tests/context-note-labels.test.js).
    function taskNotificationLabel(raw) {
      const body = String(raw || '');
      const tag = (name) => P.browserPart2._contextNoteTagText(body, name);
      const detail = tag('summary') || P.browserPart2._contextNoteFirstLine(body);
      if (/Stop hook feedback/i.test(body)) {
        // The phrase already names the producer; a note carrying extra body text
        // still shows its first line (the phrase itself is not repeated).
        for (const line of body.replace(/<\/?[a-z][a-z-]*>/gi, '\n').split('\n')) {
          const extra = line.replace(/^\s*Stop hook feedback\b[:\s-]*/i, '').trim();
          if (extra) return 'Stop hook: ' + extra;
        }
        return 'Stop hook';
      }
      // A Monitor event carries an event tag; its summary already reads "Monitor event: …".
      if (tag('event')) return detail;
      if (tag('task-id') && tag('status') && !/^a[0-9a-f]+$/i.test(tag('task-id'))) {
        return 'Background task ' + tag('status') + ': ' + detail;
      }
      return 'Subagent finished: ' + detail;
    }
    switch (provenance) {
      case 'peer': return P.browserPart2._peerNoteLabel(record);
      case 'task_notification': return taskNotificationLabel(text);
      case 'local_command': {
        const cmd = P.browserPart2._contextNoteTagText(text, 'command-name') || P.browserPart2._contextNoteFirstLine(text);
        return '/' + cmd.replace(/^\//, '');
      }
      case 'skill_load': {
        let name = '';
        const dirMatch = /Base directory for this skill:\s*([^\n]*)/i.exec(text);
        if (dirMatch) name = P.browserPart1._skillNameFromPath(dirMatch[1]);
        if (!name) {
          const reMatch = /\(Re-invocation of \/([^\s)]+)/i.exec(text);
          if (reMatch) name = reMatch[1];
        }
        return 'Skill loaded: ' + (name || 'skill');
      }
      case 'compaction': return 'Context compacted';
      case 'interrupted': return 'Interrupted';
      case 'subagent': return 'Subagent prompt';
      case 'harness_context':
      default:
        return 'Notice';
    }
  };/* @split-end s0086 */
/* @split-statement s0087 */

  S.MR.renderContextNoteHtml = function (record, i) {
    const m = record || {};
    const time = m.timestamp ? new Date(m.timestamp).toLocaleString() : '';
    const label = S.MR.contextNoteLabel(m);
    const bodyHtml = S.MR.formatMsgText(m.text || '');
    // Every context note renders collapsed; the header click toggles it.
    // A peer's sender is already named on the label line (_peerNoteLabel), so
    // the body no longer needs to be open to know who is speaking.
    return '<div class="review-msg subagent-prompt context-note" data-msg-idx="' + escHtml(String(i)) + '"'
      // The context note / subagent prompt is a disclosure host (identity from the record).
      + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('context', m, m.text || '') : '')
      + ' onclick="if(!MR.hasTextSelectionInside||!MR.hasTextSelectionInside(this)){this.classList.toggle(\'expanded\')}"'
      + ' onkeydown="' + P.browserPart1._toggleOnKeydownHandler() + '" role="button" tabindex="0">'
      + '<div class="msg-header">'
      + '<span class="msg-role"><span class="thought-chevron">▶</span><span class="context-note-label">' + escHtml(label) + '</span></span>'
      + '<span class="msg-time">' + escHtml(time) + '</span>'
      + '</div>'
      + '<div class="msg-text" onclick="event.stopPropagation()">' + bodyHtml + '</div>'
      + '</div>';
  };/* @split-end s0087 */
/* @split-statement s0088 */

  S.MR.renderCompactBoundaryHtml = function (m, i, meta) {
    const parts = [];
    if (meta.status && meta.status !== 'completed') parts.push(meta.status);
    if (meta.trigger || meta.reason) parts.push(meta.trigger || meta.reason);
    if (meta.mode) parts.push(meta.mode);
    const sourceGeneration = Number(meta.sourceGeneration || meta.source_generation || 0);
    const generation = Number(meta.generation || meta.compactionGeneration || 0);
    if (sourceGeneration || generation) parts.push('gen ' + sourceGeneration + ' → ' + generation);
    const before = P.browserPart1._fmtTokens(meta.preTokens || meta.tokensBefore);
    const after = P.browserPart1._fmtTokens(meta.postTokens || meta.tokensAfter);
    if (before || after) {
      parts.push(after ? ((before || '0') + ' → ' + after + ' tokens') : (before + ' tokens'));
    }
    const label = 'Context compacted' + (parts.length ? ' — ' + parts.join(', ') : '');
    return '<div class="compact-divider" role="separator" data-msg-idx="' + escHtml(String(i)) + '">'
      + '<span class="compact-divider-line"></span>'
      + '<span class="compact-divider-label">' + escHtml(label) + '</span>'
      + '<span class="compact-divider-line"></span>'
      + '</div>';
  };/* @split-end s0088 */
/* @split-statement s0089 */

  S.MR.renderCompactSummaryHtml = function (m, i, meta) {
    const time = m.timestamp ? new Date(m.timestamp).toLocaleString() : '';
    const preview = P.browserPart2._previewFromText(m.text, 90);
    return '<div class="review-msg skill-body compact-summary"' + S.MR.rawJsonAttrHtml(m, meta)
      // A compact-summary CARD (a <div>, not a <details>) — its open state is the
      // `expanded` class, so `apply` uses the class branch for this host (DETAILS_KINDS below).
      + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('compact', m, m.text || '') : '')
      + ' onclick="if(!MR.hasTextSelectionInside||!MR.hasTextSelectionInside(this)){this.classList.toggle(\'expanded\')}"'
      + ' onkeydown="' + P.browserPart1._toggleOnKeydownHandler() + '" role="button" tabindex="0" data-msg-idx="' + escHtml(String(i)) + '">'
      + '<div class="msg-header">'
      + '<span class="msg-role"><span class="thought-chevron">▶</span>Compacted context</span>'
      + '<span class="thought-preview">' + escHtml(preview) + '</span>'
      + S.MR.rawJsonButtonHtml()
      + '<span class="msg-time">' + escHtml(time) + '</span>'
      + '</div>'
      + '<div class="msg-text" onclick="event.stopPropagation()">' + S.MR.formatMsgText(m.text) + '</div>'
      + (meta.truncated ? '<div class="msg-truncation-note">(truncated)</div>' : '')
      + '</div>';
  };/* @split-end s0089 */
/* @split-statement s0090 */

  // ------------------------------------------------------------------
  // Coding summary card — a DETERMINISTIC, actionable wrap-up pinned above the
  // model's prose for a completed Memda coding turn. Data is composed server-side
  // (coding-run-controller buildCodingSummary): status · changed files (absolute
  // paths) · localhost preview URLs. The model's Fixed/Unsolved/next-step prose
  // renders below in the normal message body. Shared by Conversation + Review so
  // the two surfaces can't drift (HARD RULE). Read-only answers still get a
  // lightweight envelope so the user can see that no files changed and which
  // activity/source inputs the answer used.
  /* @split-declaration s0090 */ S._CSUM_STATUS = {
    completed_with_changes: { label: 'Changed', cls: 'changed' },
    completed_no_changes: { label: 'No file changes', cls: 'ok' },
    read_only_answer: { label: 'Answered', cls: 'ok' },
    // These two statuses are new terminal outcomes from deriveCodingOutcome
    // (coding-run-controller.js) — a zero-tool-call turn that asserted
    // completed work from prior context, and a resolved-but-incomplete
    // coverage gap. Both get their own badge copy so neither collapses into
    // the plain "Answered" label a genuinely fresh read-only answer gets.
    answered_from_context: { label: 'Answered from context', cls: 'warn' },
    partial_answer: { label: 'Partial', cls: 'warn' },
    blocked: { label: 'Blocked', cls: 'err' },
    failed: { label: 'Failed', cls: 'err' },
  };/* @split-end s0090 */
/* @split-statement s0091 */
  // Distinct "what changed" copy per informational (no-file-change)
  // status — kept out of _CSUM_STATUS so the badge label and the body note
  // can vary independently.
  /* @split-declaration s0091 */ S._CSUM_INFO_NOTE = {
    read_only_answer: 'No files changed. Memda delivered an answer only.',
    answered_from_context: 'Answered from earlier context — no new work this turn.',
    partial_answer: 'Partially answered — some requirements could not be verified this turn.',
  };/* @split-end s0091 */
/* @split-statement s0093 */
  S.MR.renderCodingSummaryHtml = function (s) {
    if (!s || typeof s !== 'object') return '';
    const files = Array.isArray(s.changedFiles) ? s.changedFiles : [];
    const urls = Array.isArray(s.previewUrls) ? s.previewUrls : [];
    const isProblem = s.status === 'blocked' || s.status === 'failed';
    const infoNote = Object.prototype.hasOwnProperty.call(S._CSUM_INFO_NOTE, s.status) ? S._CSUM_INFO_NOTE[s.status] : '';
    const isInformational = !!infoNote;
    const activity = s.activity && typeof s.activity === 'object' ? s.activity : {};
    const sources = Array.isArray(activity.sources) ? activity.sources : [];
    const toolCount = Number(activity.toolCount || 0);
    // Nothing actionable → no card, except read-only/answered-from-context/
    // partial-answer Memda coding turns where the absence of file changes
    // is itself the useful completion state.
    if (!files.length && !urls.length && !isProblem && !isInformational) return '';
    const st = S._CSUM_STATUS[s.status] || { label: s.status || 'Done', cls: 'ok' };
    // Un-gated from `status === 'completed_with_changes'` — every
    // status now renders its own explicit verified/unverified/not-applicable
    // state instead of a suppressed badge, so "Completed."/"Answered" never
    // appears unqualified.
    const verify = P.browserPart2._csumVerifyBadge(s);
    let html = '<div class="coding-summary-card" role="group" aria-label="Coding summary">'
      + '<div class="csum-top">'
      + '<span class="csum-badge ' + st.cls + '">' + escHtml(st.label) + '</span>'
      + verify
      + '</div>';
    if (files.length) {
      html += '<div class="csum-sec"><div class="csum-lbl">What changed · '
        + files.length + (files.length === 1 ? ' file' : ' files') + '</div><div class="csum-files">';
      for (const f of files) {
        const p = f && (f.abs || f.path) ? (f.abs || f.path) : String(f || '');
        html += '<div class="csum-file"><span class="csum-mk">•</span>'
          + '<span class="csum-path">' + escHtml(p) + '</span></div>';
      }
      html += '</div></div>';
    } else if (isInformational) {
      html += '<div class="csum-sec"><div class="csum-lbl">What changed</div><div class="csum-runbox">'
        + '<div class="csum-note">' + escHtml(infoNote) + '</div>'
        + '</div></div>';
    }
    if (sources.length) {
      html += '<div class="csum-sec"><div class="csum-lbl">Sources checked · '
        + sources.length + (sources.length === 1 ? ' item' : ' items') + '</div><div class="csum-runbox">';
      for (const source of sources) {
        const tool = source && source.tool ? source.tool : 'tool';
        const detail = source && source.detail ? source.detail : '';
        html += '<div class="csum-source"><span class="csum-source-tool">' + escHtml(tool) + '</span>'
          + (detail ? '<span class="csum-source-detail"> — ' + escHtml(detail) + '</span>' : '')
          + '</div>';
      }
      if (toolCount > sources.length) {
        html += '<div class="csum-cwd">+' + escHtml(String(toolCount - sources.length)) + ' additional activity '
          + (toolCount - sources.length === 1 ? 'step' : 'steps') + '</div>';
      }
      html += '</div></div>';
    } else if (isInformational && toolCount > 0) {
      html += '<div class="csum-sec"><div class="csum-lbl">Activity checked</div><div class="csum-runbox">'
        + '<div class="csum-note">' + escHtml(String(toolCount)) + ' activity '
        + (toolCount === 1 ? 'step' : 'steps') + ' recorded.</div></div></div>';
    }
    if (urls.length) {
      html += '<div class="csum-sec"><div class="csum-lbl">Run &amp; test</div><div class="csum-runbox">';
      for (const u of urls) {
        html += '<div class="csum-url">▸ <a href="' + escHtml(u) + '" target="_blank" rel="noopener noreferrer">'
          + escHtml(u) + '</a></div>';
      }
      if (s.cwd) html += '<div class="csum-cwd">cwd: ' + escHtml(s.cwd) + '</div>';
      html += '</div></div>';
    } else if ((files.length || isInformational) && s.cwd) {
      html += '<div class="csum-sec"><div class="csum-lbl">Where</div><div class="csum-runbox">'
        + '<div class="csum-cwd">cwd: ' + escHtml(s.cwd) + '</div></div></div>';
    }
    html += '</div>';
    return html;
  };/* @split-end s0093 */
/* @split-statement s0094 */

  // ------------------------------------------------------------------
  // Tool cards: one collapsible card per tool/shell/patch/web-search call,
  // its result filled in (paired by metadata.callId at render time on the
  // Review path, live via fillToolCardResult on the streaming path).
  // ------------------------------------------------------------------
  /* @split-declaration s0094 */ S._TOOL_CARD_KINDS = new Set(['tool_call', 'shell', 'patch', 'web_search']);/* @split-end s0094 */
/* @split-statement s0095 */

  S.MR.prettifyToolName = function (name) {
    const raw = String(name || '').trim();
    const mcp = raw.match(/^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/);
    if (mcp) return mcp[1] + ': ' + mcp[2];
    return raw || 'tool';
  };/* @split-end s0095 */
/* @split-statement s0104 */

  // call / result are messages ({text, metadata}); either may be null
  // (call-only = in-flight or interrupted; result-only = orphaned replay).
  // statusOverride (optional {status,label}) lets a caller force the header
  // chip for states that have no result message yet — e.g. the Memda fold's
  // in-flight "Working" and cosmetic "Awaiting approval". Omitted by the
  // Review/Conversation callers, so their behavior is unchanged.
  S.MR.renderToolCardHtml = function (call, result, i, statusOverride) {
    const callMeta = call ? (S.MR.messageMeta(call) || {}) : null;
    const resultMeta = result ? (S.MR.messageMeta(result) || {}) : null;
    const meta = callMeta || { kind: 'tool_call', tool: resultMeta && resultMeta.tool };
    const anchor = call || result || {};
    const time = anchor.timestamp ? new Date(anchor.timestamp).toLocaleString() : '';
    const callId = (callMeta && callMeta.callId) || (resultMeta && resultMeta.callId) || '';
    const { status, label } = (statusOverride && typeof statusOverride === 'object')
      ? { status: statusOverride.status || 'pending', label: statusOverride.label || '' }
      : P.browserPart2._toolResultStatus(resultMeta);
    const title = P.browserPart2._toolCardTitle(meta);
    const startAt = call && call.timestamp ? call.timestamp : '';
    const endAt = result && result.timestamp ? result.timestamp : '';
    const stepDuration = resultMeta && Number.isFinite(Number(resultMeta.durationMs))
      ? Number(resultMeta.durationMs)
      : '';
    const preview = callMeta ? P.browserPart2._toolCardPreview(callMeta) : P.browserPart2._previewFromText(P.browserPart2._textAfterMarkerLine(result && result.text), 90);
    return '<div class="review-msg tool-card tool-kind-' + escHtml(meta.kind) + '"'
      + (callId ? ' data-call-id="' + escHtml(callId) + '"' : '')
      + ' data-status="' + status + '"'
      + ' data-step-kind="tool" data-step-label="' + escHtml(title) + '"'
      + ' data-step-role="' + escHtml(P.browserPart2._stepRoleLabel(meta, anchor)) + '"'
      + ' data-step-start-at="' + escHtml(startAt) + '" data-step-end-at="' + escHtml(endAt) + '"'
      + ' data-step-duration-ms="' + escHtml(stepDuration) + '"'
      + S.MR.rawJsonAttrHtml(anchor, callMeta || resultMeta || {})
      // The tool card is a disclosure host; identity from the anchor record.
      + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('tool', anchor, preview) : '')
      + ' onclick="if(!MR.hasTextSelectionInside||!MR.hasTextSelectionInside(this)){this.classList.toggle(\'expanded\')}"'
      + ' onkeydown="' + P.browserPart1._toggleOnKeydownHandler() + '" role="button" tabindex="0" data-msg-idx="' + escHtml(String(i)) + '">'
      + '<div class="msg-header">'
      + '<span class="msg-role"><span class="thought-chevron">▶</span><span class="tool-card-name">' + escHtml(title) + '</span></span>'
      + '<span class="thought-preview">' + escHtml(preview) + '</span>'
      + '<span class="tool-card-status">' + escHtml(label) + '</span>'
      + S.MR.rawJsonButtonHtml()
      + '<span class="msg-time">' + escHtml(time) + '</span>'
      + '</div>'
      + '<div class="msg-text tool-card-body" onclick="event.stopPropagation()">'
      + (callMeta ? P.browserPart2._toolCardInputHtml(callMeta, call) : '')
      + P.browserPart2._toolResultOutputHtml(result)
      + '</div>'
      + '</div>';
  };/* @split-end s0104 */
/* @split-statement s0106 */

  S.MR._tcToToolMessages = function (tc) {
    if (!tc || typeof tc !== 'object') return { call: null, result: null };
    const tool = tc.name || tc.tool || 'tool';
    const callId = tc.id || tc.callId || '';
    const startTs = tc.startedAt || tc.started_at || tc.timestamp || 0;
    const endTs = tc.completedAt || tc.completed_at || tc.finishedAt || tc.timestamp || startTs;
    const rawArgs = tc.args != null ? tc.args : tc.input;
    const patchText = P.browserPart2._memdaToolPatchText(tool, rawArgs);
    let call;
    if (patchText) {
      // patch kind: MR.renderPatchDiffHtml parses the grammar after the marker line.
      call = {
        role: 'assistant', text: '[Patch]\n' + patchText, timestamp: startTs,
        metadata: { v: 1, kind: 'patch', tool, callId },
      };
    } else {
      const argsPreview = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs || {});
      call = {
        role: 'assistant', text: '[Tool: ' + tool + ']', timestamp: startTs,
        metadata: { v: 1, kind: 'tool_call', tool, callId, argsPreview },
      };
    }
    const isTerminal = tc.status === 'done' || tc.status === 'error';
    let result = null;
    if (isTerminal) {
      const isError = tc.status === 'error';
      const body = (isError ? (tc.error || tc.output || tc.result) : (tc.output || tc.result)) || '';
      const resultMeta = { v: 1, kind: 'tool_result', tool, callId, isError };
      if (typeof tc.duration_ms === 'number') resultMeta.durationMs = tc.duration_ms;
      result = {
        role: 'tool', text: '[Tool result: ' + tool + ']\n' + String(body), timestamp: endTs,
        metadata: resultMeta,
      };
    }
    return { call, result };
  };/* @split-end s0106 */
/* @split-statement s0107 */

  S.MR.toolConversationEventFromTc = function (tc) {
    if (!tc || typeof tc !== 'object') return null;
    const { call, result } = S.MR._tcToToolMessages(tc);
    if (!call && !result) return null;
    let override = null;
    if (tc.status === 'awaiting_permission') override = { status: 'awaiting', label: 'Awaiting approval' };
    else if (!result) override = { status: 'working', label: 'Working' };
    const message = result || call;
    return {
      type: message.role === 'tool' ? 'tool_result' : 'assistant',
      role: message.role,
      timestamp: message.timestamp || tc.timestamp || '',
      data: {
        type: message.role === 'tool' ? 'tool_result' : 'assistant',
        text: message.text,
        metadata: message.metadata,
        toolCardMessages: { call, result, override },
      },
    };
  };/* @split-end s0107 */
/* @split-statement s0108 */

  S.MR.toolConversationEventFromCanonical = function (rawEvent, normalized) {
    rawEvent = rawEvent || {};
    normalized = normalized || {};
    const data = rawEvent.data || {};
    const canonicalType = String(normalized.type || rawEvent.type || '').replace(/_/g, '.');
    if (!/^tool\./.test(canonicalType)) return null;
    const tool = normalized.toolName || data.toolName || data.name || data.tool || 'tool';
    const callId = normalized.toolCallId || normalized.ids && normalized.ids.toolCallId ||
      rawEvent.ids && rawEvent.ids.toolCallId || data.id || data.itemId || '';
    const rawArgs = data.input != null ? data.input
      : data.arguments != null ? data.arguments
      : data.args != null ? data.args
      : data.command != null ? { command: data.command }
      : {};
    const completed = canonicalType === 'tool.completed' || canonicalType === 'tool.failed' ||
      canonicalType === 'tool.result';
    const status = completed ? (canonicalType === 'tool.failed' || data.isError ? 'error' : 'done')
      : data.status === 'awaiting_permission' ? 'awaiting_permission' : 'running';
    return S.MR.toolConversationEventFromTc({
      id: callId,
      name: tool,
      tool,
      args: rawArgs,
      input: rawArgs,
      output: data.output != null ? data.output : normalized.text,
      result: data.result,
      error: data.error,
      status,
      timestamp: rawEvent.timestamp,
      duration_ms: data.durationMs != null ? data.durationMs : data.duration_ms,
    });
  };/* @split-end s0108 */
/* @split-statement s0109 */

  S.MR.renderToolCardHtmlFromTc = function (tc, i) {
    if (!tc || typeof tc !== 'object') return '';
    const { call, result } = S.MR._tcToToolMessages(tc);
    let override = null;
    if (tc.status === 'awaiting_permission') override = { status: 'awaiting', label: 'Awaiting approval' };
    else if (!result) override = { status: 'working', label: 'Working' };
    return S.MR.renderToolCardHtml(call, result, i || 0, override);
  };/* @split-end s0109 */
/* @split-statement s0110 */

  // ------------------------------------------------------------------
  // Diff rendering: apply_patch text (*** Begin Patch grammar) and Claude
  // structuredPatch hunks → per-file collapsible diff tables. Reuses the
  // code-review diff CSS (.cr-diff-table / .cr-diff-line add|del — linked on
  // both pages via reviews.css); the JS is intentionally NOT shared with
  // reviews.js, which is entangled with CR state (comments, context expand).
  // ------------------------------------------------------------------

  // "*** Begin Patch" grammar → [{path, op, movedTo, hunks:[{header, lines:[{type,text}]}]}]
  S.MR.parseApplyPatchText = function (text) {
    const raw = String(text || '');
    const start = raw.indexOf('*** Begin Patch');
    if (start === -1) return [];
    const lines = raw.slice(start).split('\n');
    const files = [];
    let file = null;
    let hunk = null;
    const openHunk = (header) => {
      if (!file) return;
      hunk = { header: header || '', lines: [] };
      file.hunks.push(hunk);
    };
    for (const line of lines) {
      const fileStart = line.match(/^\*\*\* (Update|Add|Delete) File: (.+)$/);
      if (fileStart) {
        file = {
          path: fileStart[2].trim(),
          op: fileStart[1].toLowerCase(),
          movedTo: '',
          hunks: [],
        };
        files.push(file);
        hunk = null;
        continue;
      }
      if (!file) continue;
      const moveTo = line.match(/^\*\*\* Move to: (.+)$/);
      if (moveTo) { file.movedTo = moveTo[1].trim(); continue; }
      if (/^\*\*\* End Patch/.test(line) || /^\*\*\* Begin Patch/.test(line)) { file = null; hunk = null; continue; }
      if (/^@@/.test(line)) { openHunk(line.replace(/^@@\s?/, '').trim()); continue; }
      const first = line[0];
      if (first === '+' || first === '-' || first === ' ') {
        if (!hunk) openHunk('');
        hunk.lines.push({
          type: first === '+' ? 'add' : (first === '-' ? 'del' : 'ctx'),
          text: line.slice(1),
        });
      }
    }
    return files.filter(f => f.hunks.length || f.op === 'delete');
  };/* @split-end s0110 */
/* @split-statement s0111 */

  // Claude toolUseResult.structuredPatch (jsdiff hunks) → the same file shape.
  S.MR.normalizeStructuredPatch = function (meta) {
    const hunksIn = meta && Array.isArray(meta.structuredPatch) ? meta.structuredPatch : [];
    if (!hunksIn.length) return [];
    const hunks = hunksIn.map(h => ({
      header: `-${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines}`,
      oldStart: Number(h.oldStart) || 0,
      newStart: Number(h.newStart) || 0,
      lines: (Array.isArray(h.lines) ? h.lines : []).map(l => {
        const s = String(l);
        const first = s[0];
        return {
          type: first === '+' ? 'add' : (first === '-' ? 'del' : 'ctx'),
          text: first === '+' || first === '-' || first === ' ' ? s.slice(1) : s,
        };
      }),
    }));
    return [{ path: String(meta.filePath || ''), op: 'update', movedTo: '', hunks }];
  };/* @split-end s0111 */
/* @split-statement s0112 */

  S.MR.renderDiffHtml = function (files, options) {
    options = options || {};
    const commentable = options.commentable === true;
    const list = Array.isArray(files) ? files : [];
    if (!list.length) return '';
    return list.map(file => {
      let adds = 0;
      let dels = 0;
      const rows = [];
      for (const hunk of file.hunks || []) {
        if (hunk.header) {
          rows.push('<tr class="cr-diff-hunk-header"><td colspan="' + (commentable ? '5' : '4') + '">@@ ' + escHtml(hunk.header) + ' @@</td></tr>');
        }
        let oldNum = Number(hunk.oldStart) || 0;
        let newNum = Number(hunk.newStart) || 0;
        const hasNums = oldNum > 0 || newNum > 0;
        for (const line of hunk.lines || []) {
          const cls = line.type === 'add' ? ' add' : (line.type === 'del' ? ' del' : '');
          if (line.type === 'add') adds++;
          if (line.type === 'del') dels++;
          let oldCell = '';
          let newCell = '';
          if (hasNums) {
            if (line.type !== 'add') oldCell = String(oldNum++);
            if (line.type !== 'del') newCell = String(newNum++);
          }
          const anchorLine = newCell || oldCell;
          const anchorSide = newCell ? 'new' : 'old';
          const anchorAttrs = commentable && anchorLine
            ? ' data-file="' + escHtml(String(file.path || '')) + '" data-line="' + escHtml(anchorLine) + '" data-side="' + anchorSide + '"'
            : '';
          const commentCell = commentable
            ? '<td class="cr-diff-comment-gutter">' + (anchorLine
              ? '<button type="button" class="cr-diff-comment-button" aria-label="Comment on ' + escHtml(String(file.path || '')) + ' line ' + escHtml(anchorLine) + '">+</button>'
              : '') + '</td>'
            : '';
          const lineText = line.text != null ? line.text : line.content;
          rows.push('<tr class="cr-diff-line' + cls + '"' + anchorAttrs + '>'
            + '<td class="cr-line-num">' + oldCell + '</td>'
            + '<td class="cr-line-num">' + newCell + '</td>'
            + '<td class="cr-line-prefix">' + (line.type === 'add' ? '+' : (line.type === 'del' ? '−' : '')) + '</td>'
            + '<td class="cr-line-content">' + escHtml(lineText == null ? '' : lineText) + '</td>'
            + commentCell
            + '</tr>');
        }
      }
      const stat = (adds ? '+' + adds : '') + (adds && dels ? ' ' : '') + (dels ? '−' + dels : '');
      const pathLabel = file.path + (file.movedTo ? ' → ' + file.movedTo : '');
      return '<div class="mr-diff-file">'
        + '<div class="mr-diff-file-header" onclick="this.parentElement.classList.toggle(\'collapsed\');event.stopPropagation()">'
        + '<span class="mr-diff-op ' + escHtml(file.op || 'update') + '">' + escHtml(file.op || 'update') + '</span>'
        + '<span class="mr-diff-path">' + escHtml(pathLabel) + '</span>'
        + (stat ? '<span class="mr-diff-stat">' + escHtml(stat) + '</span>' : '')
        + '</div>'
        + (rows.length ? '<table class="cr-diff-table">' + rows.join('') + '</table>' : '')
        + '</div>';
    }).join('');
  };/* @split-end s0112 */
/* @split-statement s0113 */

  // Tool-card hooks (declared in the tool-card section): patch-kind input and
  // structuredPatch results render as real diffs.
  S.MR.renderPatchDiffHtml = function (meta, m) {
    const files = S.MR.parseApplyPatchText(P.browserPart2._textAfterMarkerLine(m && m.text));
    if (!files.length) return '';
    return '<div class="tool-card-section tool-card-input">'
      + '<div class="tool-card-section-label">Patch</div>'
      + S.MR.renderDiffHtml(files)
      + (meta && meta.truncated ? '<div class="msg-truncation-note">(truncated)</div>' : '')
      + '</div>';
  };/* @split-end s0113 */
/* @split-statement s0114 */

  S.MR.renderStructuredPatchHtml = function (meta) {
    return S.MR.renderDiffHtml(S.MR.normalizeStructuredPatch(meta));
  };/* @split-end s0114 */
/* @split-statement s0115 */

  // Live fill-in: a tool_result event lands for a card already in the DOM
  // (matched on data-call-id by the streaming append path).
  S.MR.fillToolCardResult = function (cardEl, resultMsg) {
    if (!cardEl || !resultMsg) return false;
    const resultMeta = S.MR.messageMeta(resultMsg) || {};
    const { status, label } = P.browserPart2._toolResultStatus(resultMeta);
    cardEl.setAttribute('data-status', status);
    if (resultMsg.timestamp) cardEl.setAttribute('data-step-end-at', resultMsg.timestamp);
    if (Number.isFinite(Number(resultMeta.durationMs))) {
      cardEl.setAttribute('data-step-duration-ms', String(Number(resultMeta.durationMs)));
    }
    const statusEl = cardEl.querySelector('.tool-card-status');
    if (statusEl) statusEl.textContent = label;
    const body = cardEl.querySelector('.tool-card-body');
    if (body) {
      const existing = body.querySelector('.tool-card-output');
      if (existing) existing.remove();
      const outputHtml = P.browserPart2._toolResultOutputHtml(resultMsg);
      if (outputHtml) {
        const el = S.MR._cardElFromHtml(outputHtml);
        if (el) body.appendChild(el);
      }
    }
    return true;
  };/* @split-end s0115 */
/* @split-statement s0116 */

  S.MR._cardElFromHtml = function (html) {
    const trimmed = String(html || '').trim();
    if (!trimmed) return null;
    const tpl = document.createElement('template');
    // Trusted structural HTML from our own card renderers; message bodies
    // inside it have already been escaped/sanitized (escHtml/formatMsgText).
    tpl.innerHTML = trimmed;
    return tpl.content.firstElementChild;
  };/* @split-end s0116 */
/* @split-statement s0117 */

  // Hover-revealed {} button + lazy <pre> with the message's JSON. The JSON
  // rides in data-raw-json (escaped attribute); textContent assignment means
  // no sanitization concerns on display.
  S.MR.rawJsonAttrHtml = function (m, meta) {
    const payload = { role: m.role, text: m.text, timestamp: m.timestamp, metadata: meta };
    try { return ' data-raw-json="' + escHtml(JSON.stringify(payload)) + '"'; } catch { return ''; }
  };/* @split-end s0117 */
/* @split-statement s0118 */

  S.MR.rawJsonButtonHtml = function () {
    return '<button class="msg-raw-btn" title="Show raw JSON" '
      + 'onclick="MR.toggleRawJson(this);event.stopPropagation()">{}</button>';
  };/* @split-end s0118 */
/* @split-statement s0119 */

  S.MR.toggleRawJson = function (btn) {
    const row = btn && btn.closest ? btn.closest('[data-raw-json]') : null;
    if (!row) return;
    let pre = row.querySelector('.msg-raw-json');
    if (!pre) {
      pre = document.createElement('pre');
      pre.className = 'msg-raw-json';
      let raw = row.getAttribute('data-raw-json') || '';
      try { raw = JSON.stringify(JSON.parse(raw), null, 2); } catch { /* show as-is */ }
      pre.textContent = raw;
      row.appendChild(pre);
      return;
    }
    pre.classList.toggle('hidden');
  };/* @split-end s0119 */
/* @split-statement s0120 *//* @split-declaration s0120 */ S._stampDisclosure = (el, kind, record, text) => { if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.stampDom(el, kind, record, text); };/* @split-end s0120 */

})(globalThis.__MessageRendererCore);
