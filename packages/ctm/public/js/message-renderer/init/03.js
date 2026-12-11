// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0121 */ // DOM-built hosts; the helper lives in public/js/core/disclosure-state.js


  S.MR.renderUnknownKindHtml = function (m, i, meta) {
    const time = m.timestamp ? new Date(m.timestamp).toLocaleString() : '';
    const kindLabel = String(meta.kindHint || meta.kind || 'unknown');
    const raw = typeof meta.raw === 'string' && meta.raw ? meta.raw : JSON.stringify(meta);
    return '<div class="review-msg local-cmd unknown-kind"' + S.MR.rawJsonAttrHtml(m, meta)
      // the unknown-kind row is kind `context`.
      + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('context', m, raw) : '')
      + ' onclick="this.classList.toggle(\'expanded\')" onkeydown="' + P.browserPart1._toggleOnKeydownHandler() + '" role="button" tabindex="0" data-msg-idx="' + escHtml(String(i)) + '">'
      + '<div class="msg-header">'
      + '<span class="msg-role"><span class="thought-chevron">▶</span>Unrecorded event</span>'
      + '<span class="thought-preview">' + escHtml('kind: ' + kindLabel) + '</span>'
      + S.MR.rawJsonButtonHtml()
      + '<span class="msg-time">' + escHtml(time) + '</span>'
      + '</div>'
      + '<div class="msg-text"><pre><code>' + escHtml(raw) + '</code></pre>'
      + (meta.truncated ? '<div class="msg-truncation-note">(truncated)</div>' : '')
      + '</div>'
      + '</div>';
  };/* @split-end s0121 */
/* @split-statement s0123 */

  S.MR.isShortAssistantNarration = function (stripped) {
    const text = String(stripped || '');
    const lines = text.split('\n').filter(l => l.trim());
    const firstLine = lines[0] || '';
    return text.length < 200
      && /^(Let me |I'll |I will |I need to |Now |I can see |I should |Looking at |Checking |Reading |Searching |First,? |OK |Good|The |Here's what|Now let me)/i.test(firstLine);
  };/* @split-end s0123 */
/* @split-statement s0124 */

  S.MR.classifyMessage = function (m, stripped, isToolOnly) {
    const text = m.text || '';
    // Structured-capture rows: meta-first, before all text heuristics. Kinds
    // whose card renderer hasn't landed yet fall through to the legacy
    // pipeline (their text fallback renders exactly like pre-capture rows).
    const meta = S.MR.messageMeta(m);
    if (meta) {
      if (meta.kind === 'unknown' || !S._KNOWN_META_KINDS.has(meta.kind)) return 'unknown-kind';
      if (S._TOOL_CARD_KINDS.has(meta.kind)) return 'tool-card';
      if (meta.kind === 'tool_result') return 'tool-card-result';
      if (meta.kind === 'reasoning') return 'thinking';
      if (meta.kind === 'compact_boundary') return 'compact-boundary';
      if (meta.kind === 'compact_summary') return 'compact-summary';
    }
    // The wire-level `kind`/`provenance` is decided once at ingest
    // (packages/shared/conversation-provenance.js) — the client reads it directly
    // instead of re-deriving "is this a prompt/note" from text. Only
    // kind-less live-tail events fall through to the text tiers below.
    if (m.kind) {
      if (m.kind === 'user_prompt') return 'key';
      if (m.kind === 'context_note') return 'context-note';
      if (m.kind === 'assistant_reasoning') return 'thinking';
      if (m.kind === 'reasoning_hidden') return 'reasoning-hidden';
      if (m.kind === 'assistant_progress_summary' || m.kind === 'assistant_context_summary') return 'summary';
      // assistant_final / assistant_progress fall through to the text-shape
      // heuristics below (self-thought vs key vs normal narration length).
    }
    if ((m.role === 'assistant' || m.role === 'system') && S.MR.isCodexOperationalWarning(text)) return 'codex-warning';
    if (m.role === 'system' && S.MR.MEMDA_RUNTIME_PREFIX && text.trimStart().startsWith(S.MR.MEMDA_RUNTIME_PREFIX)) return 'self-thought';
    if (m.role === 'system' && /^\[Memda (?:error|aborted)\]/i.test(text)) return 'memda-error';
    if (P.browserPart2._isSubagentPromptMessage(m)) return 'subagent-prompt';
    // System role messages (tool results, task notifications) — treat as self-thought
    if (m.role === 'system') return 'self-thought';
    // User-role messages that are actually slash commands or injected skill
    // bodies — render compact, not as the human's words. A kind-carrying row
    // never reaches here (the `if (m.kind)` block above already returned),
    // so this text-tier detection only matters for kind-less live-tail
    // events — the one case the text tiers are kept for; it
    // is what keeps a kind-less local-command/skill-body/tool-result echo
    // from being misclassified as a genuine human prompt (_isTurnStartRecord
    // reads this msgType for exactly that decision).
    if (m.role === 'user') {
      if (S.MR.parseCommandInvocation(text)) return 'command';
      if (S.MR.parseSkillBody(text)) return 'skill-body';
      if (S.MR.parseLocalCommand(text)) return 'local-cmd';
      if (S.MR.parseToolResult(text)) return 'tool-result';
    }
    // Claude self-thought: short "Let me..." / "I'll..." / tool-only / internal narration
    if (m.role === 'assistant') {
      if (isToolOnly) return 'self-thought';
      // Short messages that are just Claude narrating what it's about to do
      if (S.MR.isShortAssistantNarration(stripped)) {
        return 'self-thought';
      }
      // Messages that are only tool badges + tiny narration
      const toolCount = (text.match(/\[Tool: [^\]]+\]/g) || []).length;
      if (toolCount > 0 && stripped.length < 150) return 'self-thought';
    }
    // Key messages: all user messages and substantive Claude responses
    if (m.role === 'user') return 'key';
    if (stripped.length > 200) return 'key';
    return 'normal';
  };/* @split-end s0124 */
/* @split-statement s0125 */

  /* @split-declaration s0125 */ S._TOOL_TOKEN_RE = /\[Tool(?: result)?:\s*([^\]]+)\]/g;/* @split-end s0125 */
/* @split-statement s0140 */

	  /**
	   * MR.buildTurns(records, ctx). The ONE turn builder
	   * both the Review string path (renderReviewTurn) and the Conversation
	   * DOM path (createConversationTurn/refreshPromptTurnMeta) consume its
	   * output.
	   * @param {Array} records
	   * @param {{runtimeLive?: boolean, latestTurnId?: string|null, importState?: 'store_behind'|'in_sync', sessionId?: string}} ctx
	   */
	  S.MR.buildTurns = function (records, ctx) {
	    ctx = ctx || {};
	    // Contract-v4 TurnRecords (lib/conversation-page-v4.js) are the Conversation tab's input;
	    // the row form below stays for the Review page and kind-less live tails.
	    if (Array.isArray(records) && records.length && records.every(P.browserPart2._isTurnRecord)) {
	      return P.browserPart2._buildTurnsFromRecords(records, ctx);
	    }
	    // Status (running/answered/unanswered/no_record) is derived per turn by
	    // MR.recomputeTurnStatus(turn, ctx) below; nothing else in the builder reads ctx.
	    const setupKey = 'setup:' + (ctx.sessionId || '');

	    const byKey = new Map();
	    const order = [];
	    let setup = null;
	    const ensureSetup = () => {
	      if (!setup) { setup = P.browserPart2._newTurn(setupKey, 'setup'); }
	      return setup;
	    };
	    const ensureTurn = (turnId) => {
	      const key = 'turn:' + turnId;
	      let t = byKey.get(key);
	      if (!t) { t = P.browserPart2._newTurn(key, 'turn'); byKey.set(key, t); order.push(key); }
	      return t;
	    };

	    let latestTouched = null;
	    (records || []).forEach((record, pageIdx) => {
	      if (!record) return;
	      // `record.msgIdx` is the record's ABSOLUTE session position when the row carries one
	      // (`historyIndex: start + index` from lib/session-messages-page.js, consumed the same way
	      // by lib/conversation-read-protocol.js's page boundary); the page-relative array position
	      // is only a fallback for records that don't have it (e.g. a kind-less live-tail event).
	      // It is stamped onto the rendered card as `data-msg-idx` and kept for compatibility ONLY:
	      // nothing in the browser maps it back to a record any more. Corrected
	      // The note this replaces
	      // claimed index.html's `selectTruncatePoint` cut truncation by this index — it does not.
	      // public/index.html:33610-33612 reads the turn card's `data-message-id` (the v2 store
	      // stableKey) and `data-ordinal` instead, and the server resolves the stableKey against the
	      // JSONL timeline. Disclosure identity now comes from `DisclosureState.recordIdentity`
	      // (never an ordinal), so no client may derive identity from this value again.
	      const absoluteIdx = record.historyIndex != null && Number.isFinite(Number(record.historyIndex))
	        ? Number(record.historyIndex)
	        : (record.messageIndex != null && Number.isFinite(Number(record.messageIndex))
	          ? Number(record.messageIndex)
	          : null);
	      record.msgIdx = absoluteIdx != null ? absoluteIdx : pageIdx;
	      // Retired kind (v27): tool activity is not a conversation row. A page
	      // served from a store that has not run v27 yet still must not show it.
	      if (record.kind === 'activity_summary' || S.MR.isToolActivityEvent(null, record)) return;
	      if (P.browserPart2._isTurnStartRecord(record)) {
	        const tid = (record.turnId && record.turnId !== 'setup')
	          ? record.turnId
	          : P.browserPart2._fallbackTurnId(record, order.length);
	        const t = ensureTurn(tid);
	        t.prompt = record;
	        latestTouched = t;
	        return;
	      }
	      const turnId = record.turnId;
	      let target;
	      if (turnId === 'setup') target = ensureSetup();
	      else if (turnId) target = ensureTurn(turnId);
	      else target = latestTouched || ensureSetup();
	      const bucket = P.browserPart2._turnBucketFor(record);
	      target[bucket].push(record);
	      target._order.push({ type: bucket, record });
	      latestTouched = target;
	    });

	    const turns = order.map((key) => byKey.get(key));
	    if (setup && setup._order.length) turns.unshift(setup);

	    for (const turn of turns) S.MR.recomputeTurnStatus(turn, ctx); if (typeof SessionUpdateRuns !== 'undefined' && SessionUpdateRuns.annotateSessionUpdateRuns) SessionUpdateRuns.annotateSessionUpdateRuns(turns);
	    return turns;
	  };/* @split-end s0140 */
/* @split-statement s0141 */

	  // Status precedence, factored out of buildTurns so the live DOM
	  // path (stream-view.js, growing one turn incrementally) can recompute a
	  // single turn's status/badges from the SAME rule the bulk builder uses,
	  // instead of re-deriving it from DOM child counts.
	  S.MR.recomputeTurnStatus = function (turn, ctx) {
	    if (!turn) return turn;
	    ctx = ctx || {};
	    if (turn.type === 'setup') { turn.status = null; turn.noRecordReason = null; return turn; }
	    if (turn.v4) {
	      // A contract-v4 record is the server's verdict on the turn: an empty body is claimed only
	      // for a record with zero entries (see MR.createEmptyConversationTurnBody), never as a
	      // "dropped response" badge. The only status a v4 turn carries is Running.
	      turn.noRecordReason = null;
	      if (turn.kind === 'compaction') { turn.status = null; return turn; }
	      const latestId = ctx.latestTurnId != null ? String(ctx.latestTurnId) : null;
	      const latest = latestId != null && turn.key === 'turn:' + latestId;
	      if (latest && (turn.generating || ctx.runtimeLive)) turn.status = 'running';
	      else turn.status = (turn.responses.length + turn.reasoning.length + (turn.notices || []).length) > 0 ? 'answered' : null;
	      return turn;
	    }
	    // A turn whose prompt record was cut off the page
	    // (turnContinuation.partial) renders "Prompt unavailable"
	    // header, never a status badge — status precedence (running/answered/
	    // unanswered/no_record) only applies once the turn has its own prompt.
	    if (!turn.prompt) { turn.status = null; turn.noRecordReason = null; return turn; }
	    const runtimeLive = !!ctx.runtimeLive;
	    const latestTurnId = ctx.latestTurnId != null ? String(ctx.latestTurnId) : null;
	    const importState = ctx.importState === 'store_behind' ? 'store_behind' : 'in_sync';
	    const isLatest = latestTurnId != null && turn.key === 'turn:' + latestTurnId;
	    if (isLatest && runtimeLive) { turn.status = 'running'; turn.noRecordReason = null; return turn; }
	    // A turn is ANSWERED when the
	    // agent produced anything at all on its side — a final response or its
	    // reasoning. (Tool activity is not a conversation row since v27.)
	    // `no_record` is reserved for a promptful turn with NO assistant-side
	    // child at all.
	    const assistantSideCount = (turn.responses || []).length
	      + (turn.reasoning || []).length;
	    if (assistantSideCount > 0) { turn.status = 'answered'; turn.noRecordReason = null; return turn; }
	    if (isLatest) { turn.status = 'unanswered'; turn.noRecordReason = null; return turn; }
	    // `no_record` ("No response recorded") is an
	    // affirmative claim that the provider was asked and dropped the
	    // response — it is only honest when the caller actually told us which
	    // turn is latest (ctx.latestTurnId non-empty). A mint/repaint site
	    // that doesn't pass latestTurnId (stream-view.js's replace-by-id
	    // repaint of the latest live prompt, and the overflow "Retry full
	    // content" hydration) must never claim a dropped response for a
	    // promptful, response-less turn it simply doesn't have enough
	    // context to judge. With latestTurnId missing: an explicit
	    // runtimeLive:false caller knows the session isn't live, so the
	    // honest read is `unanswered` (no response YET); any other case
	    // (runtimeLive true or unspecified) carries no badge at all rather
	    // than guessing.
	    if (latestTurnId == null) {
	      turn.status = ctx.runtimeLive === false ? 'unanswered' : null;
	      turn.noRecordReason = null;
	      return turn;
	    }
	    turn.status = 'no_record';
	    turn.noRecordReason = importState === 'store_behind' ? 'import_gap' : 'provider_dropped';
	    return turn;
	  };/* @split-end s0141 */
/* @split-statement s0142 */

	  S.MR.turnBucketFor = P.browserPart2._turnBucketFor;/* @split-end s0142 */
/* @split-statement s0143 */
	  S.MR.emptyTurn = function (key, type) { return P.browserPart2._newTurn(key, type); };/* @split-end s0143 */
/* @split-statement s0144 */
	  S.MR.isTurnStartRecord = P.browserPart2._isTurnStartRecord;/* @split-end s0144 */
/* @split-statement s0146 */

	  // One owner for every placeholder string a turn card can show (lint/source-pins.json pins that
	  // no second copy exists).
	  /* @split-declaration s0146 */ S._PLACEHOLDER_TEXT = Object.freeze({
	    emptyBody: 'No agent response recorded yet.',
	    running: 'Running…',
	    noSeparateResponse: 'No separate response',
	    promptUnavailable: 'Prompt unavailable',
	  });/* @split-end s0146 */
/* @split-statement s0147 */

	  /* @split-declaration s0147 */ S._NO_RECORD_REASON_TEXT = {
	    import_gap: 'The transcript import is behind the store',
	    provider_dropped: 'The provider recorded no response for this turn',
	  };/* @split-end s0147 */
/* @split-statement s0148 */ S.MR._renderTurnBodyHtml = P.browserPart2._renderTurnBodyHtml;/* @split-end s0148 */
/* @split-statement s0149 */ S.MR._populateConversationTurnBody = P.browserPart3._populateConversationTurnBody;/* @split-end s0149 */
/* @split-statement s0150 */ S.MR._appendReviewAttachmentsHtml = P.browserPart1._appendReviewAttachmentsHtml;/* @split-end s0150 */
/* @split-statement s0151 */ S.MR._formatDisplayTextHtml = P.browserPart1._formatDisplayTextHtml;/* @split-end s0151 */
/* @split-statement s0152 */ S.MR._stampRowIdentity = P.browserPart3._stampRowIdentity;/* @split-end s0152 */
/* @split-statement s0153 */ S.MR._wirePromptTurnHeader = P.browserPart3._wirePromptTurnHeader;/* @split-end s0153 */
/* @split-statement s0154 */ S.MR._PLACEHOLDER_TEXT = S._PLACEHOLDER_TEXT;/* @split-end s0154 */
/* @split-statement s0155 */ // session-update-runs.js (core) reads these off MR at call time

  // badges are duration · N details · Thinking N (M hidden). There is no reply count: a
  // turn's replies are its body, not a metric (the old "N replies" counted every assistant row).
  S.MR.turnBadges = function (turn) {
    turn = turn || {};
    const reasoning = turn.reasoning || [];
    let hidden = Number(turn.hiddenReasoningCount) || 0;
    let thinking = reasoning.length;
    if (!turn.v4) {
      hidden = reasoning.filter(r => r && r.kind === 'reasoning_hidden').length;
      thinking = reasoning.length - hidden;
    }
    // Only a contract-v4 record carries its own span; a row-form turn (Review) has no duration.
    return {
      duration: turn.v4 && turn.type !== 'setup' ? S.MR.formatTurnDuration(Number(turn.endedAtMs) - Number(turn.startedAtMs)) : '',
      details: (turn.context || []).length,
      thinking,
      hidden,
    };
  };/* @split-end s0155 */
/* @split-statement s0156 */
  // Conv view UX: the collapsed turn's answer preview
  // is the LAST responses record marked final (the run buildTurns merges), as plain text, ≤ 280
  // characters. No final answer -> '' (no preview).
  S.MR.turnAnswerPreviewText = function (turn) {
    const responses = (turn && Array.isArray(turn.responses)) ? turn.responses : [];
    let record = null;
    for (let i = responses.length - 1; i >= 0 && !record; i -= 1) {
      if (responses[i] && responses[i].final === true) record = responses[i];
    }
    if (!record) return '';
    const text = S.MR.markdownPreviewText(record.text);
    return text.length > 280 ? text.slice(0, 279).trimEnd() + '…' : text;
  };/* @split-end s0156 */
/* @split-statement s0157 */
  // Markdown -> one line of plain text for a preview: markup stripped, content kept.
  S.MR.markdownPreviewText = function (markdown) {
    return String(markdown == null ? '' : markdown)
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
      .replace(/^\s*(```|~~~)[^\n]*$/gm, ' ')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s{0,3}>\s?/gm, '')
      .replace(/^\s*(?:[-*_]\s*){3,}$/gm, ' ')
      .replace(/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-*:?\s*\|?\s*$/gm, ' ')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, '')
      .replace(/\|/g, ' ')
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
      .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1$2')
      .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
      .replace(/<\/?[A-Za-z][^>]*>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  };/* @split-end s0157 */
/* @split-statement s0158 */
  // a turn header's time. `short` is h:mm AM today, MMM d, h:mm AM otherwise (both in the
  // viewer's local zone); `full` is the toLocaleString() the header showed before, now its title.
  S.MR.formatTurnTime = function (ms, now) {
    const at = typeof ms === 'number' ? ms : Date.parse(ms == null ? '' : String(ms));
    if (!Number.isFinite(at) || at <= 0) return { short: '', full: '' };
    const date = new Date(at);
    const today = new Date(Number.isFinite(now) ? now : Date.now());
    const hours = date.getHours();
    const clock = (hours % 12 || 12) + ':' + String(date.getMinutes()).padStart(2, '0') + ' ' + (hours < 12 ? 'AM' : 'PM');
    const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
    const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getMonth()];
    return { short: sameDay ? clock : month + ' ' + date.getDate() + ', ' + clock, full: date.toLocaleString() };
  };/* @split-end s0158 */
/* @split-statement s0159 */
  // a turn section's accessible name: "You, 1:03 PM" / "Session setup".
  S.MR.turnArticleLabel = function (turn, now) {
    turn = turn || {};
    if (turn.type === 'setup') return 'Session setup';
    const prompt = turn.prompt || null;
    const at = (prompt && (Number(prompt.createdAtMs) || prompt.timestamp)) || Number(turn.startedAtMs) || 0;
    const time = S.MR.formatTurnTime(at, now).short;
    const who = prompt ? (P.browserPart2._isSubagentPromptMessage(prompt) ? 'Subagent prompt' : 'You') : 'Context';
    return time ? who + ', ' + time : who;
  };/* @split-end s0159 */
/* @split-statement s0164 */

	  S.MR.renderReviewTurn = function (turn, opts) {
	    turn = turn || {};
	    if (turn.v4 && typeof document !== 'undefined') return S.MR.createConversationTurn(turn, opts).outerHTML; if (turn.updateRun && typeof SessionUpdateRuns !== 'undefined' && SessionUpdateRuns.renderSessionUpdateTurnHtml) return SessionUpdateRuns.renderSessionUpdateTurnHtml(turn); // ONE renderer for v4; row form below is mobile (contract 2): an automated update folds into the run's collapsed entry
	    const typeClass = turn.type === 'setup' ? ' setup-turn' : '';
	    const parentUuid = turn.prompt && turn.prompt.parentUuid
	      ? ' data-parent-uuid="' + escHtml(turn.prompt.parentUuid) + '"'
	      : '';
	    // A promptless turn (older page cut mid-turn) says so instead of an empty "You" card.
	    const promptHtml = turn.type === 'setup'
	      ? '<div class="prompt-turn-setup-title">Session setup and context</div>'
	      : turn.prompt
	        ? P.browserPart2._renderTurnPromptBlock(turn.prompt)
	        : '<div class="prompt-turn-prompt-unavailable">' + S._PLACEHOLDER_TEXT.promptUnavailable + '</div>';
	    const rendered = P.browserPart2._renderTurnBodyHtml(turn);
	    const bodyHtml = rendered || '<div class="prompt-turn-empty">' + S._PLACEHOLDER_TEXT.emptyBody + '</div>';
	    return '<section class="prompt-turn' + typeClass + '" data-turn-key="' + escHtml(String(turn.key || '')) + '"' + parentUuid + '>'
	      + '<div class="prompt-turn-header" role="button" tabindex="0" aria-expanded="false">'
	      + '<span class="prompt-turn-chevron">▶</span>'
	      + '<div class="prompt-turn-head-main">' + promptHtml + '</div>'
	      + '<div class="prompt-turn-meta">' + P.browserPart2._turnBadgesHtml(turn) + '</div>'
	      + '</div>'
	      + '<div class="prompt-turn-response">'
	      + bodyHtml
	      + '</div>'
	      + '</section>';
	  };/* @split-end s0164 */
/* @split-statement s0166 */

  /* @split-declaration s0166 */ S._MEMDA_ERROR_DEFAULT_BODY = 'Memda encountered a provider error.';/* @split-end s0166 */
/* @split-statement s0167 */

  // Remediation links render as a trusted-looking action button inside our own
  // chrome, and `providerError` is PERSISTED data — so a row whose
  // remediation.url pointed at an arbitrary host would turn that button into a
  // convincing phishing link. A scheme check alone is not enough: allow only
  // same-origin paths and an explicit host allowlist. Anything else renders
  // without an action rather than with an untrusted one.
  /* @split-declaration s0167 */ S._MEMDA_REMEDIATION_HOSTS = ['console.anthropic.com', 'docs.anthropic.com', 'platform.claude.com', 'support.anthropic.com'];/* @split-end s0167 */
/* @split-statement s0170 */

  S.MR.renderReviewMsg = function (m, i, msgType) {
    const metaCard = S.MR.renderMetaCardHtml(m, i);
    if (metaCard) return metaCard;
    const time = m.timestamp ? new Date(m.timestamp).toLocaleString() : '';
    const displayText = P.browserPart1._messageTextForDisplay(m.role === 'user' ? S._userPromptMarkdown(m.text || '') : (m.text || ''));
    const attachmentHtml = P.browserPart1._appendReviewAttachmentsHtml(Object.assign({}, m, { text: m.text || '' }));
    const textHtml = P.browserPart1._formatDisplayTextHtml(m.role === 'user' ? S._userPromptMarkdown(m.text || '') : (m.text || ''), attachmentHtml ? '<span class="msg-empty">(image attachment)</span>' : '');
    const hasRenderedText = !!String(textHtml || '').trim();
    const needsCollapse = displayText.length > 1500 || displayText.split('\n').length > 30;
    const stripped = displayText.replace(/\[Tool: [^\]]+\]/g, '').trim();
    const isToolOnly = stripped.length === 0 && /\[Tool: /.test(displayText);
    if (!msgType) msgType = S.MR.classifyMessage(m, stripped, isToolOnly);

    if (msgType === 'context-note') return S.MR.renderContextNoteHtml(m, i);
    if (msgType === 'reasoning-hidden') return S.MR.renderReasoningRecordHtml(m, i);

    if (msgType === 'command') {
      // Slash-command invocation. The args are what the human actually typed
      // after `/name`. Render as a real user message but with a small badge
      // identifying the command — the badge replaces the raw envelope clutter.
      const cmd = S.MR.parseCommandInvocation(m.text) || { name: '', args: '' };
      const cmdMessage = Object.assign({}, m, { text: cmd.args || '' });
      const cmdAttachmentHtml = P.browserPart1._appendReviewAttachmentsHtml(cmdMessage);
      const argsHtml = P.browserPart1._formatDisplayTextHtml(cmd.args || '', cmdAttachmentHtml ? '<span class="msg-empty">(image attachment)</span>' : '<span class="msg-empty">(no arguments)</span>');
      return '<div class="review-msg user key-msg command-invocation">'
        + '<div class="msg-header">'
        + '<span class="msg-role">You</span>'
        + '<span class="msg-cmd-badge" title="Slash command">/' + escHtml(cmd.name) + '</span>'
        + '<span class="msg-time">' + escHtml(time) + '</span>'
        + '</div>'
        + '<div class="msg-text" data-msg-idx="' + i + '">' + argsHtml + '</div>'
        + cmdAttachmentHtml
        + '</div>';
    }

    if (msgType === 'skill-body') {
      // Skill body — Claude Code injects these so the model has the skill
      // available, but they aren't user input. Render as a compact collapsed
      // pill with the skill name; the body is hidden behind a click.
      const skill = S.MR.parseSkillBody(m.text) || { skillName: 'skill' };
      const preview = '📚 Skill loaded: ' + skill.skillName;
      return '<div class="review-msg skill-body"'
        + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('skill', m, m.text || '') : '')
        + ' onclick="this.classList.toggle(\'expanded\')">'
        + '<div class="msg-header">'
        + '<span class="msg-role"><span class="thought-chevron">▶</span>Context</span>'
        + '<span class="thought-preview">' + escHtml(preview) + '</span>'
        + '<span class="msg-time">' + escHtml(time) + '</span>'
        + '</div>'
        + '<div class="msg-text" data-msg-idx="' + i + '">' + textHtml + '</div>'
        + '</div>';
    }

    if (msgType === 'local-cmd') {
      const lc = S.MR.parseLocalCommand(m.text) || { stream: 'output', output: '' };
      const preview = lc.output.split('\n').find(l => l.trim()) || '';
      const truncated = preview.length > 90 ? preview.slice(0, 90) + '…' : preview;
      return '<div class="review-msg local-cmd"'
        + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('local-cmd', m, m.text || '') : '')
        + ' onclick="this.classList.toggle(\'expanded\')">'
        + '<div class="msg-header">'
        + '<span class="msg-role"><span class="thought-chevron">▶</span>Local ' + escHtml(lc.stream) + '</span>'
        + '<span class="thought-preview">' + escHtml(truncated) + '</span>'
        + '<span class="msg-time">' + escHtml(time) + '</span>'
        + '</div>'
        + '<div class="msg-text" data-msg-idx="' + i + '"><pre><code>' + escHtml(lc.output) + '</code></pre></div>'
        + '</div>';
    }

    if (msgType === 'tool-result') {
      const tr = S.MR.parseToolResult(m.text) || { label: 'Tool result', preview: '', output: m.text || '' };
      return '<div class="review-msg tool-result local-cmd"'
        + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('tool-result', m, m.text || '') : '')
        + ' onclick="this.classList.toggle(\'expanded\')">'
        + '<div class="msg-header">'
        + '<span class="msg-role"><span class="thought-chevron">▶</span>' + escHtml(tr.label) + '</span>'
        + '<span class="thought-preview">' + escHtml(tr.preview) + '</span>'
        + '<span class="msg-time">' + escHtml(time) + '</span>'
        + '</div>'
        + '<div class="msg-text" data-msg-idx="' + i + '"><pre><code>' + escHtml(tr.output) + '</code></pre></div>'
        + '</div>';
    }

    if (msgType === 'summary') {
      const preview = stripped.replace(/\n/g, ' ').slice(0, 90) + (stripped.length > 90 ? '…' : '');
      return '<div class="review-msg ' + m.role + ' summary"'
        + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('summary', m, m.text || '') : '')
        + ' onclick="this.classList.toggle(\'expanded\')">'
        + '<div class="msg-header">'
        + '<span class="msg-role"><span class="thought-chevron">▶</span>System <span class="thought-preview">' + escHtml(preview) + '</span></span>'
        + '<span class="msg-time">' + escHtml(time) + '</span>'
        + '</div>'
        + '<div class="msg-text" data-msg-idx="' + i + '">' + textHtml + '</div>'
        + '</div>';
    }

    const isMemdaError = msgType === 'memda-error';
    if (isMemdaError) {
      const memdaErrorCard = P.browserPart3._renderMemdaErrorCard(m, i, time);
      if (memdaErrorCard) return memdaErrorCard;
    }
    const isKey = msgType === 'key' || isMemdaError;
    if (!hasRenderedText && !isToolOnly && !attachmentHtml) return '';
    const roleLabel = isMemdaError ? 'Memda Error' : (m.role === 'user' ? 'You' : (m.agentLabel || m.roleLabel || 'Claude'));
    return '<div class="review-msg ' + m.role + (isToolOnly ? ' tool-only' : '') + (isKey ? ' key-msg' : '') + (isMemdaError ? ' memda-error-msg' : '') + '">'
      + '<div class="msg-header">'
      + '<span class="msg-role">' + escHtml(roleLabel) + '</span>'
      + '<span class="msg-time">' + escHtml(time) + '</span>'
      + '</div>'
      + '<div class="msg-text' + (needsCollapse ? ' collapsed' : '') + '" data-msg-idx="' + i + '"'
      // The collapsible host
      // carries its OWN identity (DisclosureState, loaded with the other core modules) so the state
      // store never has to map an ordinal back to a record. Only a collapsible host needs it, and the
      // module is guarded because public/index.html loads the renderer before the core modules.
      + (needsCollapse && typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('msg', m, displayText) : '')
      + '>' + textHtml + '</div>'
      + attachmentHtml
      + (needsCollapse ? '<button class="msg-expand visible" onclick="toggleMsgExpand(this)">Show more</button>' : '')
      + '</div>';
  };/* @split-end s0170 */
/* @split-statement s0171 */

  S.MR.renderSelfThoughtMsg = function (m, i, stripped) {
    const time = m.timestamp ? new Date(m.timestamp).toLocaleString() : '';
    const textHtml = S.MR.formatMsgText(m.text);
    const toolSummary = P.browserPart2._summarizeNames(P.browserPart2._toolNamesFromText(m.text));
    const preview = toolSummary || P.browserPart2._previewFromText(stripped);
    const groupClass = toolSummary ? 'thought-group tool-activity-group' : 'thought-group';
    const roleLabel = m.agentLabel || m.roleLabel || 'Claude';
    return '<div class="' + groupClass + '"'
      // a single-thought group keys on its own (first) record (kind `thought`).
      + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('thought', m, stripped) : '')
      + ' onclick="this.classList.toggle(\'expanded\')">'
      + '<div class="thought-group-header">'
      + '<span class="thought-group-label"><span class="thought-chevron">▶</span>' + escHtml(roleLabel) + '</span>'
      + '<span class="thought-group-preview">' + escHtml(preview) + '</span>'
      + '<span class="thought-group-time">' + escHtml(time) + '</span>'
      + '</div>'
      + '<div class="thought-group-items">'
      + '<div class="review-msg assistant tool-activity-item" data-msg-idx="' + i + '">'
      + '<div class="msg-text">' + textHtml + '</div></div>'
      + '</div></div>';
  };/* @split-end s0171 */
/* @split-statement s0172 */

  S.MR.renderSelfThoughtItem = function (m, i, stripped) {
    const time = m.timestamp ? new Date(m.timestamp).toLocaleString() : '';
    const textHtml = S.MR.formatMsgText(m.text);
    const toolNames = P.browserPart2._toolNamesFromText(m.text);
    const dataTools = toolNames.length ? ' data-tool-names="' + escHtml(toolNames.join(',')) + '"' : '';
    const roleLabel = m.agentLabel || m.roleLabel || 'Claude';
    return '<div class="review-msg assistant tool-activity-item" data-msg-idx="' + i + '"' + dataTools + '>'
      + '<div class="msg-header">'
      + '<span class="msg-role">' + escHtml(roleLabel) + '</span>'
      + '<span class="msg-time">' + escHtml(time) + '</span>'
      + '</div>'
      + '<div class="msg-text">' + textHtml + '</div></div>';
  };/* @split-end s0172 */
/* @split-statement s0173 */

	  S.MR.groupMessages = function (messages) {
	    const groups = [];
      // Tool-call ↔ tool-result pairing by metadata.callId: a result claims
      // the FIRST unclaimed call with its id; claimed results are skipped at
      // their own index (they render inside the call's card). Results can be
      // non-adjacent (parallel tool calls interleave).
      const resultIdxByCallId = new Map();
      const claimedResultIdxs = new Set();
      for (let ri = 0; ri < messages.length; ri += 1) {
        const rMeta = S.MR.messageMeta(messages[ri]);
        if (rMeta && rMeta.kind === 'tool_result' && rMeta.callId && !resultIdxByCallId.has(rMeta.callId)) {
          resultIdxByCallId.set(rMeta.callId, ri);
        }
      }
      let sessionWarningItems = null;
      let sessionWarningsInserted = false;
      const collectSessionWarnings = () => {
        if (sessionWarningItems) return sessionWarningItems;
        sessionWarningItems = [];
        for (let wi = 0; wi < messages.length; wi += 1) {
          const wm = messages[wi];
          const ws = wm.text.replace(/\[Tool: [^\]]+\]/g, '').trim();
          const wto = ws.length === 0 && /\[Tool: /.test(wm.text);
          if (S.MR.classifyMessage(wm, ws, wto) !== 'codex-warning') continue;
          sessionWarningItems.push({ m: wm, i: typeof wm._reviewIdx === 'number' ? wm._reviewIdx : wi, stripped: ws, isToolOnly: wto });
        }
        return sessionWarningItems;
      };
	    let i = 0;
	    while (i < messages.length) {
	      const m = messages[i];
	      const idx = typeof m._reviewIdx === 'number' ? m._reviewIdx : i;
	      const stripped = m.text.replace(/\[Tool: [^\]]+\]/g, '').trim();
	      const isToolOnly = stripped.length === 0 && /\[Tool: /.test(m.text);
	      const msgType = S.MR.classifyMessage(m, stripped, isToolOnly);

      if (msgType === 'tool-card') {
        const callMeta = S.MR.messageMeta(m);
        let result = null;
        const resultIdx = callMeta && callMeta.callId ? resultIdxByCallId.get(callMeta.callId) : undefined;
        if (resultIdx !== undefined && resultIdx > i && !claimedResultIdxs.has(resultIdx)) {
          claimedResultIdxs.add(resultIdx);
          const rm = messages[resultIdx];
          result = { m: rm, i: typeof rm._reviewIdx === 'number' ? rm._reviewIdx : resultIdx };
        }
        groups.push({ type: 'tool-card', call: { m, i: idx }, result });
        i++;
      } else if (msgType === 'tool-card-result') {
        if (!claimedResultIdxs.has(i)) {
          // Orphaned result (call outside this page/window) — completed card.
          groups.push({ type: 'tool-card', call: null, result: { m, i: idx } });
        }
        i++;
      } else if (msgType === 'codex-warning') {
        if (!sessionWarningsInserted) {
          groups.push({ type: 'codex-warning-group', items: collectSessionWarnings() });
          sessionWarningsInserted = true;
        }
        i++;
      } else if (msgType === 'self-thought') {
        const groupItems = [];
        while (i < messages.length) {
          const gm = messages[i];
	          const gs = gm.text.replace(/\[Tool: [^\]]+\]/g, '').trim();
	          const gto = gs.length === 0 && /\[Tool: /.test(gm.text);
	          if (S.MR.classifyMessage(gm, gs, gto) !== 'self-thought') break;
	          groupItems.push({ m: gm, i: typeof gm._reviewIdx === 'number' ? gm._reviewIdx : i, stripped: gs, isToolOnly: gto });
	          i++;
	        }
	        groups.push({ type: 'thought-group', items: groupItems });
	      } else {
	        groups.push({ type: 'message', m, i: idx, msgType, stripped, isToolOnly });
	        i++;
	      }
    }
    return groups;
  };/* @split-end s0173 */
/* @split-statement s0174 */

  S.MR.renderGroup = function (g) {
    if (g.type === 'message') {
      return S.MR.renderReviewMsg(g.m, g.i, g.msgType);
    }
    if (g.type === 'tool-card') {
      return S.MR.renderToolCardHtml(g.call && g.call.m, g.result && g.result.m, g.call ? g.call.i : g.result.i);
    }
    if (g.type === 'codex-warning-group') {
      return S.MR.renderCodexWarningGroup(g.items || []);
    }
    // thought-group
    const groupItems = g.items;
    if (groupItems.length === 1) {
      return S.MR.renderSelfThoughtMsg(groupItems[0].m, groupItems[0].i, groupItems[0].stripped);
    }
    const toolNames = groupItems.flatMap(gi => P.browserPart2._toolNamesFromText(gi.m.text));
    const toolSummary = P.browserPart2._summarizeNames(toolNames);
    const firstPreview = groupItems.map(gi => gi.stripped).find(s => s.length > 0) || '';
    const preview = toolSummary || P.browserPart2._previewFromText(firstPreview, 80);
    const firstTime = groupItems[0].m.timestamp ? new Date(groupItems[0].m.timestamp).toLocaleString() : '';
    const lastTime = groupItems[groupItems.length - 1].m.timestamp ? new Date(groupItems[groupItems.length - 1].m.timestamp).toLocaleString() : '';
    const timeLabel = firstTime === lastTime ? firstTime : firstTime + ' – ' + lastTime;
    const groupClass = toolSummary ? 'thought-group tool-activity-group' : 'thought-group';
    const roleLabel = groupItems[0].m.agentLabel || groupItems[0].m.roleLabel || 'Claude';
    return '<div class="' + groupClass + '"'
      // a thought group keys on its FIRST member record (kind `thought`).
      + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('thought', groupItems[0].m, groupItems[0].stripped) : '')
      + ' onclick="this.classList.toggle(\'expanded\')">'
      + '<div class="thought-group-header">'
      + '<span class="thought-group-label"><span class="thought-chevron">▶</span>' + escHtml(roleLabel)
      + '<span class="thought-group-count">— ' + groupItems.length + ' steps</span></span>'
      + '<span class="thought-group-preview">' + escHtml(preview) + '</span>'
      + '<span class="thought-group-time">' + escHtml(timeLabel) + '</span>'
      + '</div>'
      + '<div class="thought-group-items">'
      + groupItems.map(gi => S.MR.renderSelfThoughtItem(gi.m, gi.i, gi.stripped)).join('')
      + '</div></div>';
  };/* @split-end s0174 */
/* @split-statement s0178 */

  S.MR.buildOperationalTurnModel = function (run, options) {
    if (!S.TurnSteps) return null;
    const opts = options || {};
    return S.TurnSteps.normalizeRun(run.map(P.browserPart3._operationalEntry), {
      roleLabel: opts.roleLabel || P.browserPart3._operationalRole(run),
      turnEndAt: opts.turnEndAt,
      nowMs: opts.nowMs,
    });
  };/* @split-end s0178 */
/* @split-statement s0181 */

  // Every operational run uses the same reasoning-led component. Reasoning or
  // progress owns the following tool calls; leading calls form one explicit
  // tools-only card. A lone step deliberately uses the same contract so Review
  // and live Conversation cannot drift at the one/many boundary.
  S.MR.renderGroups = function (groups) {
    const list = groups || [];
    const out = [];
    let i = 0;
    while (i < list.length) {
      if (P.browserPart3._isOperationalActivityGroup(list[i])) {
        let j = i;
        const run = [];
        while (j < list.length && P.browserPart3._isOperationalActivityGroup(list[j])) { run.push(list[j]); j += 1; }
        const boundary = j < list.length ? P.browserPart3._operationalAnchor(list[j]) : null;
        out.push(P.browserPart3._renderToolCallGroup(run, { turnEndAt: boundary && boundary.timestamp }));
        i = j;
        continue;
      }
      out.push(S.MR.renderGroup(list[i]));
      i += 1;
    }
    return out.join('');
  };/* @split-end s0181 */
/* @split-statement s0182 */

  S.MR.renderCodexWarningGroup = function (items) {
    const warningItems = items || [];
    if (!warningItems.length) return '';
    const uniqueItems = P.browserPart1._dedupeWarningItems(warningItems);
    const firstTime = warningItems[0].m.timestamp ? new Date(warningItems[0].m.timestamp).toLocaleString() : '';
    const lastTime = warningItems[warningItems.length - 1].m.timestamp ? new Date(warningItems[warningItems.length - 1].m.timestamp).toLocaleString() : '';
    const timeLabel = firstTime === lastTime ? firstTime : firstTime + ' – ' + lastTime;
    const count = warningItems.length;
    return '<div class="thought-group codex-warning-group"'
      // the warning group keys on its FIRST member record (kind `summary`).
      + (typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState.hostAttrs('summary', warningItems[0].m, warningItems[0].m && warningItems[0].m.text) : '')
      + ' onclick="this.classList.toggle(\'expanded\')" onkeydown="' + P.browserPart1._toggleOnKeydownHandler() + '" role="button" tabindex="0" aria-label="Codex warnings, collapsed">'
      + '<div class="thought-group-header">'
      + '<span class="thought-group-label"><span class="thought-chevron">▶</span>Codex warnings'
      + '<span class="thought-group-count">— ' + count + ' warning' + (count === 1 ? '' : 's') + '</span></span>'
      + '<span class="thought-group-preview">' + escHtml(P.browserPart1._warningSummary(warningItems)) + '</span>'
      + '<span class="thought-group-time">' + escHtml(timeLabel) + '</span>'
      + '</div>'
      + '<div class="thought-group-items">'
      + uniqueItems.map((item) => S.MR.renderCodexWarningItem(item)).join('')
      + '</div></div>';
  };/* @split-end s0182 */
/* @split-statement s0183 */

  S.MR.renderCodexWarningItem = function (item) {
    const m = item.m || {};
    const time = m.timestamp ? new Date(m.timestamp).toLocaleString() : '';
    const textHtml = S.MR.formatMsgText(m.text || '');
    const preview = P.browserPart1._warningPreview(m.text || '');
    const repeat = item.count && item.count > 1 ? '<span class="codex-warning-repeat">×' + item.count + '</span>' : '';
    return '<div class="review-msg assistant codex-warning-item" data-msg-idx="' + escHtml(String(item.i || 0)) + '">'
      + '<div class="msg-header">'
      + '<span class="msg-role">Warning</span>'
      + repeat
      + '<span class="thought-preview">' + escHtml(preview) + '</span>'
      + '<span class="msg-time">' + escHtml(time) + '</span>'
      + '</div>'
      + '<div class="msg-text">' + textHtml + '</div>'
      + '</div>';
  };/* @split-end s0183 */
/* @split-statement s0185 */

  S.MR.refreshConversationWarningGroup = function (group) {
    if (!group || !group.querySelector) return;
    const items = group.querySelector('.thought-group-items');
    if (!items) return;
    const rows = Array.from(items.children || []);
    const countEl = group.querySelector('.thought-group-count');
    if (countEl) {
      const warningCount = rows.length;
      countEl.textContent = '— ' + warningCount + ' warning' + (warningCount === 1 ? '' : 's');
    }
    const labels = new Map();
    for (const row of rows) {
      const label = row.dataset?.warningLabel || 'warning';
      labels.set(label, (labels.get(label) || 0) + 1);
    }
    const previewEl = group.querySelector('.thought-group-preview');
    if (previewEl) {
      previewEl.textContent = Array.from(labels.entries())
        .map(([label, count]) => label + (count > 1 ? ' ×' + count : ''))
        .join(', ');
    }
    const timeEl = group.querySelector('.thought-group-time');
    if (timeEl) {
      const f = group.dataset.firstTime || rows[0]?.dataset?.time || '';
      const l = group.dataset.lastTime || rows[rows.length - 1]?.dataset?.time || '';
      timeEl.textContent = (f && l && f !== l) ? f + ' – ' + l : (l || f);
    }
  };/* @split-end s0185 */
/* @split-statement s0186 */

  S.MR.createConversationWarningGroup = function (evt, time) {
    const group = document.createElement('div');
    group.className = 'thought-group conv-warning-group codex-warning-group';
    group.dataset.firstTime = time || '';
    group.dataset.lastTime = time || '';
    // the DOM-built warning group keys on its first (only) member record.
    S._stampDisclosure(group, 'summary', (evt && evt.data) || evt, evt && evt.data && evt.data.text);
    group.addEventListener('click', () => group.classList.toggle('expanded')); group.__ctmOwnToggle = true; // DOM-built row, so the page's document-level review handler must skip it (index.html)

    const header = document.createElement('div');
    header.className = 'thought-group-header';
    const label = document.createElement('span');
    label.className = 'thought-group-label';
    const chev = document.createElement('span');
    chev.className = 'thought-chevron';
    chev.textContent = '▶';
    label.appendChild(chev);
    const labelText = document.createElement('span');
    labelText.textContent = 'Codex warnings';
    label.appendChild(labelText);
    const count = document.createElement('span');
    count.className = 'thought-group-count';
    count.textContent = '— 1 warning';
    label.appendChild(count);

    const preview = document.createElement('span');
    preview.className = 'thought-group-preview';
    const info = P.browserPart1._codexWarningInfo(evt?.data?.text || '') || { label: 'warning' };
    preview.textContent = info.label;
    const tEl = document.createElement('span');
    tEl.className = 'thought-group-time';
    tEl.textContent = time || '';
    header.appendChild(label);
    header.appendChild(preview);
    header.appendChild(tEl);

    const items = document.createElement('div');
    items.className = 'thought-group-items';
    items.appendChild(P.browserPart3._createWarningItemRow(evt, time));
    group.appendChild(header);
    group.appendChild(items);
    S.MR.refreshConversationWarningGroup(group);
    return group;
  };/* @split-end s0186 */
/* @split-statement s0189 */

  S.MR.refreshConversationSystemGroup = function (group) {
    if (!group || !group.querySelector) return;
    const items = group.querySelector('.thought-group-items');
    if (!items) return;
    const rows = Array.from(items.children || []);
    const countEl = group.querySelector('.thought-group-count');
    if (countEl) {
      const eventCount = rows.length;
      countEl.textContent = '— ' + eventCount + ' event' + (eventCount === 1 ? '' : 's');
    }
    const previews = [];
    for (const row of rows) {
      const p = row.dataset?.systemPreview || '';
      if (p && !previews.includes(p)) previews.push(p);
    }
    const previewEl = group.querySelector('.thought-group-preview');
    if (previewEl) {
      previewEl.textContent = previews.length === 1 ? previews[0] : (previews[0] || 'No details recorded');
    }
    const timeEl = group.querySelector('.thought-group-time');
    if (timeEl) {
      const f = group.dataset.firstTime || rows[0]?.dataset?.time || '';
      const l = group.dataset.lastTime || rows[rows.length - 1]?.dataset?.time || '';
      timeEl.textContent = (f && l && f !== l) ? f + ' – ' + l : (l || f);
    }
  };/* @split-end s0189 */
/* @split-statement s0190 */

  S.MR.createConversationSystemGroup = function (evt, time) {
    const group = document.createElement('div');
    group.className = 'thought-group conv-system-group system-activity-group';
    group.dataset.firstTime = time || '';
    group.dataset.lastTime = time || '';
    // the DOM-built system group keys on its first (only) member record.
    S._stampDisclosure(group, 'summary', (evt && evt.data) || evt, evt && evt.data && evt.data.text);
    group.addEventListener('click', () => group.classList.toggle('expanded')); group.__ctmOwnToggle = true; // DOM-built row, so the page's document-level review handler must skip it (index.html)

    const header = document.createElement('div');
    header.className = 'thought-group-header';
    const label = document.createElement('span');
    label.className = 'thought-group-label';
    const chev = document.createElement('span');
    chev.className = 'thought-chevron';
    chev.textContent = '▶';
    label.appendChild(chev);
    const labelText = document.createElement('span');
    labelText.textContent = 'System';
    label.appendChild(labelText);
    const count = document.createElement('span');
    count.className = 'thought-group-count';
    count.textContent = '— 1 event';
    label.appendChild(count);

    const preview = document.createElement('span');
    preview.className = 'thought-group-preview';
    preview.textContent = 'No details recorded';
    const tEl = document.createElement('span');
    tEl.className = 'thought-group-time';
    tEl.textContent = time || '';
    header.appendChild(label);
    header.appendChild(preview);
    header.appendChild(tEl);

    const items = document.createElement('div');
    items.className = 'thought-group-items';
    items.appendChild(P.browserPart3._createSystemActivityItemRow(evt, time));
    group.appendChild(header);
    group.appendChild(items);
    S.MR.refreshConversationSystemGroup(group);
    return group;
  };/* @split-end s0190 */
/* @split-statement s0191 */

  // ------------------------------------------------------------------
  // Conversation-tab renderers — return DOM elements with event
  // listeners attached directly. Used inside the active session view
  // alongside the raw terminal.
  // ------------------------------------------------------------------

  // Build a collapsible block matching the Review page pattern: a clickable
  // header with a chevron + one-line preview, and a hidden body that
  // expands on click. Click anywhere on the header to toggle.
  S.MR._buildCollapsible = function (headerLabel, headerLabelColor, preview, bodyEl, record) {
    const wrap = document.createElement('div');
    wrap.className = 'conv-collapsible';
    wrap.style.cssText = 'margin-top:6px;font-size:11px;color:#999';
    // the "Tools" block (kind `conv-tools`) keys on the record it belongs to.
    // Its open state is an inline body style, not a class — `apply`/`_isOpenNow` handle that kind.
    S._stampDisclosure(wrap, 'conv-tools', record || {}, preview);

    const header = document.createElement('div');
    header.className = 'conv-collapsible-header';
    header.style.cssText = 'cursor:pointer;user-select:none;display:flex;align-items:center;gap:4px;padding:2px 0';

    const chevron = document.createElement('span');
    chevron.className = 'conv-chevron';
    chevron.textContent = '▶';
    chevron.style.cssText = 'font-size:9px;display:inline-block;transition:transform 0.15s';

    const label = document.createElement('span');
    label.style.cssText = 'font-weight:600;color:' + (headerLabelColor || '#999');
    label.textContent = headerLabel;

    const previewEl = document.createElement('span');
    previewEl.style.cssText = 'color:var(--fg-dim,#888);font-style:italic;font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0';
    previewEl.textContent = preview;

    header.appendChild(chevron);
    header.appendChild(label);
    if (preview) header.appendChild(previewEl);

    bodyEl.style.display = 'none';
    bodyEl.style.marginTop = '4px';

    header.addEventListener('click', () => {
      const expanded = bodyEl.style.display !== 'none';
      bodyEl.style.display = expanded ? 'none' : 'block';
      chevron.style.transform = expanded ? '' : 'rotate(90deg)';
    });

    wrap.appendChild(header);
    wrap.appendChild(bodyEl);
    return wrap;
  };/* @split-end s0191 */

})(globalThis.__MessageRendererCore);
