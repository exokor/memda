// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0192 */

  S.MR.refreshConversationActivityGroup = function (group) {
    if (!group || !group.querySelector) return;
    if (P.browserPart3._isConversationCombinedActivityGroup(group)) {
      S.MR.refreshConversationCombinedActivityGroup(group);
      return;
    }
    const items = group.querySelector('.thought-group-items');
    if (!items) return;
    const rows = Array.from(items.children || []);
    const countEl = group.querySelector('.thought-group-count');
    if (countEl) {
      const stepCount = rows.length;
      countEl.textContent = '— ' + stepCount + ' step' + (stepCount === 1 ? '' : 's');
    }
    const toolNames = [];
    const previews = [];
    for (const row of rows) {
      const rawTools = row.dataset?.toolNames || '';
      if (rawTools) {
        for (const name of rawTools.split(',')) {
          const clean = name.trim();
          if (clean) toolNames.push(clean);
        }
      }
      const p = row.dataset?.activityPreview || '';
      if (p) previews.push(p);
    }
    const previewEl = group.querySelector('.thought-group-preview');
    if (previewEl) {
      previewEl.textContent = P.browserPart2._summarizeNames(toolNames) || previews[0] || '';
    }
    const timeEl = group.querySelector('.thought-group-time');
    if (timeEl) {
      const f = group.dataset.firstTime || rows[0]?.dataset?.time || '';
      const l = group.dataset.lastTime || rows[rows.length - 1]?.dataset?.time || '';
      timeEl.textContent = (f && l && f !== l) ? f + ' – ' + l : (l || f);
    }
  };/* @split-end s0192 */
/* @split-statement s0193 */

  // Conversation rows now share the `.review-msg` CSS classes with
  // Review, run text through `MR.formatMsgText` for markdown + tool badges,
  // and get Show-more affordances + per-message timestamps. Conversation
  // keeps its own collapsed-by-default tool block (chevron + preview) and
  // parentUuid dedup behavior.
  //
  // Event role lookup: in production the server emits
  //   `{ type: 'stream-event', ...evt }` and the spread overwrites the
  // envelope type with evt.type ('user' / 'assistant' / 'tool_result' /
  // 'summary'). In the unit-test harness, the envelope shape is
  // `{ type: 'stream-event', data: { type: 'assistant', ... } }`. Look
  // at evt.type first, fall back to evt.data.type.
  /* @split-declaration s0193 */ S._ROLES = ['user', 'assistant', 'tool_result', 'summary', 'system'];/* @split-end s0193 */
/* @split-statement s0194 */
  // Tool activity is never a conversation row: every entry point drops it HERE.
  S.MR.isToolActivityEvent = function (evt, record) {
    const rec = record || (evt && evt.data) || {};
    if (rec.kind || (evt && evt.kind)) return false; // a typed durable row is never a tool row
    const type = String(rec.type || rec.role || (evt && evt.eventType) || (evt && evt.type) || '').toLowerCase();
    if (/^tool(?:_use|_result|_call)?$/.test(type)) return true;
    const meta = S.MR.messageMeta(evt) || S.MR.messageMeta(rec);
    if (meta && (S._TOOL_CARD_KINDS.has(meta.kind) || meta.kind === 'tool_result')) return true;
    const text = String(rec.text || '');
    if (!text) return type === 'assistant' && Array.isArray(rec.toolUses) && rec.toolUses.length > 0;
    const stripped = text.replace(/\[Tool(?: result)?:\s*[^\]]*\]/g, '');
    return stripped.length !== text.length && !stripped.trim();
  };/* @split-end s0194 */
/* @split-statement s0199 */

  // conversation_card_headerless_total{reason}: a Conversation turn whose prompt rendered to
  // null. Reuses the client-diag channel (stream-view _sendClientDiagBeacon); best-effort.
  /* @split-declaration s0199 */ S._headerlessCounts = {};/* @split-end s0199 */
/* @split-statement s0200 */
  // Every full-window projection re-mints all resident turns, so one promptless card would
  // beacon on every page, resume and live row. Once per (session, turn, reason) per page load.
  /* @split-declaration s0200 */ S._headerlessReported = new Set();/* @split-end s0200 */
/* @split-statement s0203 */
  S.MR.headerlessCounts = S._headerlessCounts;/* @split-end s0203 */
/* @split-statement s0207 */

	  S.MR.renderConversationEvent = function (evt) {
	    // Memda's OWN chat (memda-session.js) still shows its live tool cards
	    // through this pair; it is the one caller allowed past the tool gate.
	    const toolPair = evt && evt.data && evt.data.toolCardMessages;
	    if (toolPair && (toolPair.call || toolPair.result)) {
	      const paired = S.MR._cardElFromHtml(S.MR.renderToolCardHtml(
	        toolPair.call || null, toolPair.result || null,
	        evt.data && evt.data.msgIdx || 0, toolPair.override || null));
	      if (paired) return paired;
	    }
	    if (S.MR.isToolActivityEvent(evt)) return null;
	    // Structured-capture rows render the SAME HTML string the Review page
	    // gets (renderMetaCardHtml), hydrated into a DOM element — parity by
	    // construction. Falls through when the kind has no card renderer.
	    const evtMeta = S.MR.messageMeta(evt);
	    if (evtMeta) {
	      const metaMsg = {
	        role: (evt.data && evt.data.type) || evt.type || 'system',
	        text: P.browserPart3._conversationEventTextValue(evt),
	        timestamp: evt.timestamp || (evt.data && evt.data.timestamp) || '',
	        metadata: evtMeta,
	      };
	      const card = S.MR._cardElFromHtml(S.MR.renderMetaCardHtml(metaMsg, evt.data && evt.data.msgIdx || 0));
	      if (card) return card;
	    }
	    const text = P.browserPart3._conversationEventTextValue(evt);
	    const toolUses = evt.data?.toolUses || [];

    let evType = S._ROLES.includes(evt.type) ? evt.type : null;
    if (!evType && S._ROLES.includes(evt.data?.type)) evType = evt.data.type;
    if (!evType) return null;
    if (evType === 'system') evType = 'summary';

    // Empty user events used to be dropped in
    // Conversation (legacy `if (!text) return null`), but Review classifies
    // them as `summary` and shows a compact collapsible row. Render them
    // the same way so context isn't silently lost when the user toggles
    // between views. The non-empty-but-no-text-and-no-tools case for other
    // roles is still skipped to avoid blank rows.
    if (!text && !toolUses.length && evType !== 'summary' && evType !== 'user') return null;

    const time = evt.timestamp ? new Date(evt.timestamp).toLocaleString() : '';

    if (evType === 'user') {
      if (P.browserPart3._isSystemOnlyUserEvent(evt, text)) {
        // System-only user message (tool_result blocks, hooks, etc.) —
        // render as a compact summary row that the user can expand if
        // they want to inspect. Matches Review's classifier output.
        if (P.browserPart3._isLowValueSystemSummary(evt, text, toolUses)) {
          return S.MR.createConversationSystemGroup(evt, time);
        }
        return P.browserPart3._buildConversationSummaryRow(evt, time, { roleClass: 'user', label: 'System' });
      }
      // Slash-command invocation — extract args; render with a /cmd badge.
      const cmd = S.MR.parseCommandInvocation(text);
      if (cmd) {
        const div = document.createElement('div');
        div.className = 'review-msg user key-msg command-invocation';
        if (evt.data?.parentUuid) div.dataset.parentUuid = evt.data.parentUuid;
        const header = P.browserPart3._makeHeader('You', time, text);
        const badge = document.createElement('span');
        badge.className = 'msg-cmd-badge';
        badge.title = 'Slash command';
        badge.textContent = '/' + cmd.name;
        // Insert the badge between role and time so layout matches Review.
        header.insertBefore(badge, header.querySelector('.msg-time') || null);
        div.appendChild(header);
        const cmdMessage = Object.assign({}, evt.data || {}, { text: cmd.args || '' });
        if (cmd.args || S.MR.extractImageAttachments(cmdMessage).length) {
          P.browserPart4._appendTextWithExpand(div, cmd.args, cmdMessage, { emptyHtml: '<span class="msg-empty">(image attachment)</span>' });
        } else {
          const empty = document.createElement('div');
          empty.className = 'msg-text';
          const emptySpan = document.createElement('span');
          emptySpan.className = 'msg-empty';
          emptySpan.textContent = '(no arguments)';
          empty.appendChild(emptySpan);
          div.appendChild(empty);
        }
        return div;
      }
      // Injected skill body — collapsed context pill.
      const skill = S.MR.parseSkillBody(text);
      if (skill) {
        const div = document.createElement('div');
        div.className = 'review-msg skill-body';
        if (evt.data?.parentUuid) div.dataset.parentUuid = evt.data.parentUuid;
        div.addEventListener('click', () => S.MR.toggleDisclosureRow(div)); div.__ctmOwnToggle = true; if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.stampDom(div, 'skill', (evt && evt.data) || evt, text); // the Conversation twin of the Review skill-body (same kind + identity)
        const header = document.createElement('div');
        header.className = 'msg-header'; S.MR.wireDisclosureRowHeader(div, header); // a keyboard-operable button with state
        const role = document.createElement('span');
        role.className = 'msg-role';
        const chev = document.createElement('span');
        chev.className = 'thought-chevron';
        chev.textContent = '▶';
        role.appendChild(chev);
        const ctxLabel = document.createElement('span');
        ctxLabel.textContent = 'Context';
        role.appendChild(ctxLabel);
        const preview = document.createElement('span');
        preview.className = 'thought-preview';
        preview.textContent = '📚 Skill loaded: ' + skill.skillName;
        header.appendChild(role);
        header.appendChild(preview);
        if (time) {
          const t = document.createElement('span');
          t.className = 'msg-time';
          t.textContent = time;
          header.appendChild(t);
        }
        div.appendChild(header);
        // Body uses DOMPurify (defense-in-depth around marked output).
        P.browserPart4._appendTextWithExpand(div, text, evt.data || evt);
        return div;
      }
      // Local command output — same compact-collapsible treatment.
      const lc = S.MR.parseLocalCommand(text);
      if (lc) {
        const div = document.createElement('div');
        div.className = 'review-msg local-cmd';
        if (evt.data?.parentUuid) div.dataset.parentUuid = evt.data.parentUuid;
        div.addEventListener('click', () => S.MR.toggleDisclosureRow(div)); div.__ctmOwnToggle = true; if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.stampDom(div, 'local-cmd', (evt && evt.data) || evt, text); // the Conversation twin of the Review local-command row
        const header = document.createElement('div');
        header.className = 'msg-header'; S.MR.wireDisclosureRowHeader(div, header); // a keyboard-operable button with state
        const role = document.createElement('span');
        role.className = 'msg-role';
        const chev2 = document.createElement('span');
        chev2.className = 'thought-chevron';
        chev2.textContent = '▶';
        role.appendChild(chev2);
        const lcLabel = document.createElement('span');
        lcLabel.textContent = 'Local ' + lc.stream;
        role.appendChild(lcLabel);
        const previewLine = lc.output.split('\n').find(l => l.trim()) || '';
        const truncated = previewLine.length > 90 ? previewLine.slice(0, 90) + '…' : previewLine;
        const preview = document.createElement('span');
        preview.className = 'thought-preview';
        preview.textContent = truncated;
        header.appendChild(role);
        header.appendChild(preview);
        if (time) {
          const t = document.createElement('span');
          t.className = 'msg-time';
          t.textContent = time;
          header.appendChild(t);
        }
        div.appendChild(header);
        const body = document.createElement('div');
        body.className = 'msg-text';
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = lc.output;
        pre.appendChild(code);
        body.appendChild(pre);
        div.appendChild(body);
        return div;
      }
      const toolResult = S.MR.parseToolResult(text);
      if (toolResult) {
        const div = document.createElement('div');
        div.className = 'review-msg tool-result local-cmd';
        if (evt.data?.parentUuid) div.dataset.parentUuid = evt.data.parentUuid;
        div.addEventListener('click', () => S.MR.toggleDisclosureRow(div)); div.__ctmOwnToggle = true; if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.stampDom(div, 'tool-result', (evt && evt.data) || evt, text); // the Conversation twin of the Review tool-result row
        const header = document.createElement('div');
        header.className = 'msg-header'; S.MR.wireDisclosureRowHeader(div, header); // a keyboard-operable button with state
        const role = document.createElement('span');
        role.className = 'msg-role';
        const chev = document.createElement('span');
        chev.className = 'thought-chevron';
        chev.textContent = '▶';
        role.appendChild(chev);
        const label = document.createElement('span');
        label.textContent = toolResult.label;
        role.appendChild(label);
        const preview = document.createElement('span');
        preview.className = 'thought-preview';
        preview.textContent = toolResult.preview;
        header.appendChild(role);
        header.appendChild(preview);
        if (time) {
          const t = document.createElement('span');
          t.className = 'msg-time';
          t.textContent = time;
          header.appendChild(t);
        }
        div.appendChild(header);
        const body = document.createElement('div');
        body.className = 'msg-text';
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = toolResult.output;
        pre.appendChild(code);
        body.appendChild(pre);
        div.appendChild(body);
        return div;
      }
      const div = document.createElement('div');
      div.className = 'review-msg user';
      if (evt.data?.parentUuid) div.dataset.parentUuid = evt.data.parentUuid;
      div.appendChild(P.browserPart3._makeHeader('You', time, text));
      if (!P.browserPart4._appendTextWithExpand(div, S._userPromptMarkdown(text), evt.data || evt)) return null;
      return div;
    }

    if (evType === 'assistant') {
      if (S.MR.isCodexOperationalWarning(text)) {
        return S.MR.createConversationWarningGroup(evt, time);
      }
      // Self-thought detection: matches Review's `classifyMessage` so the
      // conversation tab groups the same things Review does. Two flavors:
      //   1) Tool-only — empty text + populated toolUses[] (live shape) OR
      //      text is purely "[Tool: X]" tokens (historical shape).
      //   2) Short narration — Claude saying "Let me…" / "I'll…" / etc., or
      //      tool badges + tiny narration. These break Review's grouping if
      //      they fall into the regular row path here, so the row count
      //      diverged from Review (107 vs 131 on a 200-msg sample).
      const TOOL_TAG_RE = /\[Tool:\s*([^\]]+)\]/g;
      let toolNames = toolUses.map(t => t.name);
      // After stripping tool badges, what's left is the narration body — used
      // both to detect tool-only and to drive Review's narration heuristic.
      const stripped = (text || '').replace(TOOL_TAG_RE, '').trim();
      let isSelfThought = false;
      if (!text && toolUses.length) {
        isSelfThought = true;
      } else if (text) {
        if (!stripped) {
          // Text is purely "[Tool: X]" tokens — extract names.
          const matches = text.matchAll(TOOL_TAG_RE);
          const namesFromText = Array.from(matches, m => m[1].trim());
          if (namesFromText.length) {
            isSelfThought = true;
            toolNames = namesFromText;
          }
        } else {
          // Mirror Review's narration rules from MR.classifyMessage.
          const shortNarration = S.MR.isShortAssistantNarration(stripped);
          const toolCount = (text.match(/\[Tool: [^\]]+\]/g) || []).length;
          const toolPlusTinyNarration = toolCount > 0 && stripped.length < 150;
          if (shortNarration || toolPlusTinyNarration) {
            isSelfThought = true;
            // Pull any tool names that ARE in the text so the preview shows them.
            if (toolCount > 0) {
              toolNames = Array.from(text.matchAll(TOOL_TAG_RE), m => m[1].trim());
            }
          }
        }
      }
      if (isSelfThought) {
        const group = document.createElement('div');
        group.className = 'thought-group conv-tool-group tool-activity-group';
        group.dataset.firstTime = time;
        group.dataset.lastTime = time;
        group.addEventListener('click', () => group.classList.toggle('expanded')); group.__ctmOwnToggle = true; if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.stampDom(group, 'thought', (evt && evt.data) || evt, stripped); // the single-member thought group keys on its own record
        const header = document.createElement('div');
        header.className = 'thought-group-header';
        const label = document.createElement('span');
        label.className = 'thought-group-label';
        const chev = document.createElement('span');
        chev.className = 'thought-chevron';
        chev.textContent = '▶';
        label.appendChild(chev);
        const claudeText = document.createElement('span');
        claudeText.textContent = 'Claude';
        label.appendChild(claudeText);
        const count = document.createElement('span');
        count.className = 'thought-group-count';
        count.textContent = '— 1 step';
        label.appendChild(count);
        const preview = document.createElement('span');
        preview.className = 'thought-group-preview';
        // Narration without tools shows the first ~80 chars of stripped text;
        // pure-tool turns show the tool list; mixed (narration + tools) shows
        // narration first since that's the human-readable summary.
        if (stripped) {
          const t = stripped.replace(/\n/g, ' ');
          preview.textContent = t.length > 80 ? t.slice(0, 80) + '…' : t;
        } else {
          preview.textContent = toolNames.join(', ');
        }
        const tEl = document.createElement('span');
        tEl.className = 'thought-group-time';
        tEl.textContent = time;
        header.appendChild(label);
        header.appendChild(preview);
        header.appendChild(tEl);
        const items = document.createElement('div');
        items.className = 'thought-group-items';
        const itemRow = document.createElement('div');
        itemRow.className = 'review-msg assistant tool-activity-item';
        if (evt.data?.parentUuid) itemRow.dataset.parentUuid = evt.data.parentUuid;
        if (time) itemRow.dataset.time = time;
        if (toolNames.length) itemRow.dataset.toolNames = toolNames.join(',');
        if (stripped) itemRow.dataset.activityPreview = P.browserPart2._previewFromText(stripped, 90);
        const itemBody = document.createElement('div');
        itemBody.className = 'msg-text';
        if (stripped) {
          // Render the narration text (with markdown + tool badges) — same
          // formatter Review's renderSelfThoughtItem uses.
          const safe = (typeof DOMPurify !== 'undefined')
            ? DOMPurify.sanitize(S.MR.formatMsgText(text))
            : S.MR.formatMsgText(text);
          itemBody.innerHTML = safe;
        } else {
          // Pure tool-only: list each tool name on its own line.
          for (const name of toolNames) {
            const line = document.createElement('div');
            line.style.cssText = 'padding:2px 0;color:#aaa';
            line.textContent = name;
            itemBody.appendChild(line);
          }
        }
        itemRow.appendChild(itemBody);
        items.appendChild(itemRow);
        group.appendChild(header);
        group.appendChild(items);
        S.MR.refreshConversationActivityGroup(group);
        return group;
      }
      // Mixed (text + maybe tools) — keep the existing per-row layout with
      // a collapsible Tools(N) block. Substantive text is the "key message"
      // case and shouldn't get folded into a thought-group.
      const div = document.createElement('div');
      div.className = 'review-msg assistant';
      if (evt.data?.parentUuid) div.dataset.parentUuid = evt.data.parentUuid;
      const rowUsage = evt.data?.metadata?.usage;
      if (rowUsage && S.MR.usageTokensTotal(rowUsage) > 0) {
        div.dataset.usageTokens = String(S.MR.usageTokensTotal(rowUsage));
        div.dataset.usageTitle = S.MR.usageTitle(rowUsage);
      }
      const roleLabel = 'Assistant' + (evt.data?.model ? ' (' + evt.data.model + ')' : '');
      div.appendChild(P.browserPart3._makeHeader(roleLabel, time, text));
      if (text) {
        const hasTextBody = P.browserPart4._appendTextWithExpand(div, text, evt.data || evt);
        if (!hasTextBody && !toolUses.length) return null;
      }
      else if (!toolUses.length) return null;
      if (toolUses.length) {
        const body = document.createElement('div');
        body.style.cssText = 'padding-left:12px';
        for (const tool of toolUses) {
          const toolLine = document.createElement('div');
          toolLine.style.cssText = 'padding:2px 0;color:#aaa';
          toolLine.textContent = tool.name;
          body.appendChild(toolLine);
        }
        const headerLabel = 'Tools (' + toolUses.length + ')';
        const preview = toolUses.map(t => t.name).join(', ');
        div.appendChild(S.MR._buildCollapsible(headerLabel, '#a0d4a0', preview, body, (evt && evt.data) || evt)); // The record keys the disclosure store
      }
      return div;
    }

    if (evType === 'tool_result') {
      if (!text) return null;
      const firstLine = (text.split('\n').find(l => l.trim()) || '').trim();
      const preview = firstLine.length > 100 ? firstLine.slice(0, 97) + '…' : firstLine;
      const group = document.createElement('div');
      group.className = 'thought-group conv-tool-group tool-activity-group tool-result-group';
      group.dataset.firstTime = time;
      group.dataset.lastTime = time;
      group.addEventListener('click', () => group.classList.toggle('expanded')); group.__ctmOwnToggle = true; if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.stampDom(group, 'tool-result', (evt && evt.data) || evt, text); // the Conversation twin of the Review tool-result row

      const header = document.createElement('div');
      header.className = 'thought-group-header';
      const label = document.createElement('span');
      label.className = 'thought-group-label';
      const chev = document.createElement('span');
      chev.className = 'thought-chevron';
      chev.textContent = '▶';
      label.appendChild(chev);
      const labelText = document.createElement('span');
      labelText.textContent = 'Tools';
      label.appendChild(labelText);
      const count = document.createElement('span');
      count.className = 'thought-group-count';
      count.textContent = '— 1 step';
      label.appendChild(count);
      const previewEl = document.createElement('span');
      previewEl.className = 'thought-group-preview';
      previewEl.textContent = preview;
      const tEl = document.createElement('span');
      tEl.className = 'thought-group-time';
      tEl.textContent = time;
      header.appendChild(label);
      header.appendChild(previewEl);
      header.appendChild(tEl);

      const items = document.createElement('div');
      items.className = 'thought-group-items';
      const itemRow = document.createElement('div');
      itemRow.className = 'review-msg tool-only tool-activity-item tool-result-item';
      if (evt.data?.parentUuid) itemRow.dataset.parentUuid = evt.data.parentUuid;
      if (time) itemRow.dataset.time = time;
      if (preview) itemRow.dataset.activityPreview = preview;
      const itemBody = document.createElement('div');
      itemBody.className = 'msg-text';
      itemBody.style.cssText = 'white-space:pre-wrap;color:#bbb;max-height:300px;overflow-y:auto;font-size:12px';
      itemBody.textContent = text;
      itemRow.appendChild(itemBody);
      items.appendChild(itemRow);
      group.appendChild(header);
      group.appendChild(items);
      S.MR.refreshConversationActivityGroup(group);
      return group;
    }

    if (evType === 'summary') {
      if (P.browserPart3._isLowValueSystemSummary(evt, text, toolUses)) {
        return S.MR.createConversationSystemGroup(evt, time);
      }
      return P.browserPart3._buildConversationSummaryRow(evt, time, { roleClass: 'system', label: 'System' });
    }

	    return null;
	  };/* @split-end s0207 */
/* @split-statement s0210 */

	  // Kind/provenance-first when the live event already carries them
	  // (data.kind); kind-less events fall back to the structural/text checks —
	  // the same fallback tier _isTurnStartRecord uses for kind-less records.
	  // Image-echo rows are no longer special-cased here: they are dropped at
	  // ingest and never reach the client as a candidate prompt.
	  S.MR.isConversationPromptEvent = function (evt) {
	    const data = evt && evt.data && typeof evt.data === 'object' ? evt.data : {};
	    if (data.kind) return data.kind === 'user_prompt' && data.provenance === 'human';
	    if (P.browserPart3._conversationEventType(evt) !== 'user') return false;
	    const text = P.browserPart3._conversationEventText(evt);
	    if (!text) return false;
	    if (P.browserPart3._isSystemOnlyUserEvent(evt, text)) return false;
	    if (S.MR.parseSkillBody(text) || S.MR.parseLocalCommand(text) || S.MR.parseToolResult(text)) return false;
	    return true;
	  };/* @split-end s0210 */
/* @split-statement s0211 */

	  S.MR.setPromptTurnExpanded = function (turnEl, expanded) {
	    if (!turnEl) return;
	    const has = turnEl.classList && turnEl.classList.contains('expanded');
	    if (expanded && !has) turnEl.classList.add('expanded');
	    if (!expanded && has) turnEl.classList.remove('expanded');
	    const header = turnEl.querySelector('.prompt-turn-header');
	    if (header) header.setAttribute('aria-expanded', expanded ? 'true' : 'false');
	  };/* @split-end s0211 */
/* @split-statement s0212 */
	  // The skill-body / local-cmd / tool-result rows were click-only <div>s.
	  // Their header becomes the role=button (DisclosureState's aria target is the first role=button
	  // descendant), focusable, toggled by Enter/Space; the click on the row keeps aria-expanded true.
	  S.MR.toggleDisclosureRow = function (row) {
	    if (!row || !row.classList) return;
	    row.classList.toggle('expanded');
	    const header = row.querySelector && row.querySelector('[role="button"]');
	    if (header) header.setAttribute('aria-expanded', row.classList.contains('expanded') ? 'true' : 'false');
	  };/* @split-end s0212 */
/* @split-statement s0213 */
	  S.MR.wireDisclosureRowHeader = function (row, header) {
	    if (!row || !header) return;
	    header.setAttribute('role', 'button');
	    header.setAttribute('tabindex', '0');
	    header.setAttribute('aria-expanded', 'false');
	    header.addEventListener('keydown', (ev) => {
	      if (ev.key !== 'Enter' && ev.key !== ' ' && ev.key !== 'Spacebar') return;
	      ev.preventDefault();
	      S.MR.toggleDisclosureRow(row);
	    });
	  };/* @split-end s0213 */
/* @split-statement s0214 */
	  // A Conv turn's open/closed choice lives in DisclosureState under two kinds
	  // (the store keeps only "open" records, so "the owner closed it" is its own record). A turn with no
	  // record takes the default: the latest turn at the tail, or a running turn, opens.
	  S.MR.promptTurnChoice = function (sessionId, turnKey) {
	    const store = typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState : null;
	    if (!store || !sessionId || !turnKey) return null;
	    const key = 'id:' + turnKey;
	    if (store.isOpen(sessionId, 'conv-turn-closed', key, '')) return 'closed';
	    if (store.isOpen(sessionId, 'conv-turn', key, '')) return 'open';
	    return null;
	  };/* @split-end s0214 */
/* @split-statement s0215 */
	  S.MR.rememberPromptTurnChoice = function (turnEl, expanded, sessionId) {
	    const store = typeof DisclosureState !== 'undefined' && DisclosureState ? DisclosureState : null;
	    const turnKey = turnEl && turnEl.dataset ? String(turnEl.dataset.turnKey || '') : '';
	    if (!store || !sessionId || !turnKey) return false;
	    const key = 'id:' + turnKey;
	    store.remember({ dataset: { disclosureKind: 'conv-turn', disclosureKey: key } }, !!expanded, sessionId);
	    store.remember({ dataset: { disclosureKind: 'conv-turn-closed', disclosureKey: key } }, !expanded, sessionId);
	    return true;
	  };/* @split-end s0215 */
/* @split-statement s0216 */
	  S.MR.conversationTurnOpenByDefault = function (turn, ctx, sessionId) {
	    if (!turn || turn.type === 'setup' || turn.kind === 'compaction' || turn.updateRun) return false;
	    const choice = S.MR.promptTurnChoice(sessionId || (ctx && ctx.sessionId) || '', String(turn.key || ''));
	    if (choice) return choice === 'open';
	    const latestId = ctx && ctx.latestTurnId != null ? String(ctx.latestTurnId) : '';
	    return (!!latestId && turn.key === 'turn:' + latestId) || turn.status === 'running' || turn.generating === true;
	  };/* @split-end s0216 */
/* @split-statement s0217 */
	  // The collapsed turn's "Agent" preview, inside the header under the owner prompt. Re-synced
	  // from turn state on every meta refresh (a live answer can arrive after the card was minted).
	  S.MR.syncTurnAnswerPreview = function (turnEl, turn) {
	    const header = turnEl && turnEl.querySelector ? turnEl.querySelector('.prompt-turn-header') : null;
	    const main = header && header.querySelector('.prompt-turn-head-main');
	    if (!main) return;
	    const text = turn && turn.type !== 'setup' ? S.MR.turnAnswerPreviewText(turn) : '';
	    let preview = main.querySelector('.prompt-turn-answer-preview');
	    if (!text) {
	      if (preview) preview.remove();
	      if (header.getAttribute('aria-describedby') !== null) header.removeAttribute('aria-describedby');
	      return;
	    }
	    if (!preview) {
	      preview = document.createElement('div');
	      preview.className = 'prompt-turn-answer-preview';
	      preview.id = 'tp-' + String((turn && (turn.turnId || turn.key)) || 'turn').replace(/[^A-Za-z0-9_-]/g, '_');
	      const label = document.createElement('b');
	      label.textContent = 'Agent '; // the trailing space separates the label from the text in the accessible description too
	      preview.appendChild(label);
	      const body = document.createElement('span');
	      body.className = 'prompt-turn-answer-preview-text';
	      preview.appendChild(body);
	      main.appendChild(preview);
	    }
	    const span = preview.querySelector('.prompt-turn-answer-preview-text');
	    if (span && span.textContent !== text) span.textContent = text;
	    header.setAttribute('aria-describedby', preview.id);
	  };/* @split-end s0217 */
/* @split-statement s0218 */

	  S.MR.getPromptTurnBody = function (turnEl) {
	    return turnEl && turnEl.querySelector ? turnEl.querySelector('.prompt-turn-response') : null;
	  };/* @split-end s0218 */
/* @split-statement s0226 */

	  S.MR.refreshConversationCombinedActivityGroup = function (group) {
	    if (!group || !group.querySelector) return;
	    P.browserPart3._markConversationCombinedActivityGroup(group);
	    const items = group.querySelector('.thought-group-items');
	    if (!items) return;
	    const rows = Array.from(items.children || []);
	    const countEl = group.querySelector('.thought-group-count');
	    if (countEl) {
	      const itemCount = rows.length;
	      countEl.textContent = '— ' + itemCount + ' item' + (itemCount === 1 ? '' : 's');
	    }
	    const toolNames = [];
	    const previews = [];
	    let systemCount = 0;
	    let toolResultCount = 0;
	    for (const row of rows) {
	      if (!row || !row.classList) continue;
	      if (row.classList.contains('system-activity-item')) systemCount += 1;
	      if (row.classList.contains('tool-result-item')) toolResultCount += 1;
	      const rawTools = row.dataset?.toolNames || '';
	      if (rawTools) {
	        for (const name of rawTools.split(',')) {
	          const clean = name.trim();
	          if (clean) toolNames.push(clean);
	        }
	      }
	      const preview = row.dataset?.activityPreview || row.dataset?.systemPreview || '';
	      if (preview && preview !== 'No details recorded') previews.push(preview);
	    }
	    const summaryParts = [];
	    const toolSummary = P.browserPart2._summarizeNames(toolNames);
	    if (toolSummary) summaryParts.push(toolSummary);
	    if (!toolSummary && toolResultCount) summaryParts.push(toolResultCount + ' tool result' + (toolResultCount === 1 ? '' : 's'));
	    if (systemCount) summaryParts.push(systemCount + ' system event' + (systemCount === 1 ? '' : 's'));
	    if (!summaryParts.length && previews.length) summaryParts.push(previews[0]);
	    const previewEl = group.querySelector('.thought-group-preview');
	    if (previewEl) previewEl.textContent = summaryParts.join(' · ') || 'Activity';
	    const timeEl = group.querySelector('.thought-group-time');
	    if (timeEl) {
	      const f = group.dataset.firstTime || rows[0]?.dataset?.time || '';
	      const l = group.dataset.lastTime || rows[rows.length - 1]?.dataset?.time || '';
	      timeEl.textContent = (f && l && f !== l) ? f + ' – ' + l : (l || f);
	    }
	  };/* @split-end s0226 */
/* @split-statement s0228 */

	  S.MR.hasTextSelectionInside = function (root) {
	    if (typeof window === 'undefined' || !root || typeof window.getSelection !== 'function') return false;
	    const sel = window.getSelection();
	    if (!sel || sel.isCollapsed || !String(sel.toString() || '').trim()) return false;
	    return P.browserPart3._nodeWithin(root, sel.anchorNode) || P.browserPart3._nodeWithin(root, sel.focusNode);
	  };/* @split-end s0228 */
/* @split-statement s0229 */

	  S.MR.isPromptTurnPromptTextTarget = function (ev, headerEl) {
	    if (!ev || !headerEl || !ev.target || !ev.target.closest) return false;
	    const textEl = ev.target.closest('.prompt-turn-prompt .msg-text');
	    return !!(textEl && headerEl.contains(textEl));
	  };/* @split-end s0229 */
/* @split-statement s0230 */

	  S.MR.shouldKeepPromptTextSelection = function (ev, headerEl) {
	    if (!S.MR.isPromptTurnPromptTextTarget(ev, headerEl)) return false;
	    return S.MR.hasTextSelectionInside(headerEl);
	  };/* @split-end s0230 */
/* @split-statement s0231 */

	  // Real-browser evidence (conversation-layout.spec.js:923): a selection
	  // guard that blocks the toggle UNCONDITIONALLY makes a COLLAPSED turn
	  // un-expandable while any stale selection lingers inside its header — the
	  // Review pane never explicitly clears selection before a click, so its
	  // "click to expand" stopped working outright. The only scenario this
	  // guard exists to prevent is a drag-to-select ending on an ALREADY
	  // EXPANDED turn accidentally collapsing it; expanding a collapsed turn is
	  // always safe and must never be suppressed by a selection.
	  S.MR.shouldIgnorePromptTurnHeaderToggle = function (ev, headerEl) {
	    if (!ev || !headerEl || !ev.target || !ev.target.closest) return false;
	    if (ev.target.closest('a,button,input,textarea,select')) return true;
	    const turnEl = headerEl.closest && headerEl.closest('.prompt-turn');
	    const isExpanded = !!(turnEl && turnEl.classList && turnEl.classList.contains('expanded'));
	    if (!isExpanded) return false;
	    if (S.MR.shouldKeepPromptTextSelection(ev, headerEl)) return true;
	    return S.MR.hasTextSelectionInside(headerEl);
	  };/* @split-end s0231 */
/* @split-statement s0232 */

	  S.MR.coalescePromptTurnToolActivity = function (turnEl) {
	    const body = S.MR.getPromptTurnBody(turnEl);
	    if (!body || !body.children) return null;
	    let target = null;
	    let targetKind = null;
	    let merged = false;
	    for (const child of Array.from(body.children || [])) {
	      if (!P.browserPart3._isFoldableOperationalActivityGroup(child)) {
	        if (P.browserPart3._isConversationWarningGroup(child)) {
	          target = null;
	          targetKind = null;
	        }
	        continue;
	      }
	      const childKind = P.browserPart3._isConversationCombinedActivityGroup(child)
	        ? 'activity'
	        : (P.browserPart3._isConversationToolActivityGroup(child) ? 'tool' : 'system');
	      if (!target) {
	        target = child;
	        targetKind = childKind;
	        continue;
	      }
	      const targetItems = target.querySelector('.thought-group-items');
	      const childItems = child.querySelector('.thought-group-items');
	      if (!targetItems || !childItems) continue;
	      const shouldPromote = targetKind === 'activity' || childKind === 'activity' || childKind !== targetKind;
	      const keepExpanded = target.classList.contains('expanded') || child.classList.contains('expanded');
	      while (childItems.firstChild) targetItems.appendChild(childItems.firstChild);
	      const childLast = child.dataset && child.dataset.lastTime;
	      if (childLast) target.dataset.lastTime = childLast;
	      if (keepExpanded && target.classList && !target.classList.contains('expanded')) target.classList.add('expanded');
	      child.remove();
	      if (shouldPromote) {
	        P.browserPart3._markConversationCombinedActivityGroup(target);
	        targetKind = 'activity';
	      }
	      merged = true;
	    }
	    if (target && P.browserPart3._isConversationCombinedActivityGroup(target) && typeof S.MR.refreshConversationCombinedActivityGroup === 'function') {
	      S.MR.refreshConversationCombinedActivityGroup(target);
	    } else if (target && P.browserPart3._isConversationSystemGroup(target) && typeof S.MR.refreshConversationSystemGroup === 'function') {
	      S.MR.refreshConversationSystemGroup(target);
	    } else if (target && typeof S.MR.refreshConversationActivityGroup === 'function') {
	      S.MR.refreshConversationActivityGroup(target);
	    }
	    return { target, merged };
	  };/* @split-end s0232 */
/* @split-statement s0233 */

	  // Badges come from turn.status/counts ONLY — never DOM-children
	  // counting. `turn` is optional; when omitted, the state stashed on the
	  // element by createConversationTurn / a previous refresh is reused so
	  // existing call sites that only pass the element keep working.
	  S.MR.refreshPromptTurnMeta = function (turnEl, turn) {
	    if (!turnEl || !turnEl.querySelector) return; if (turnEl.dataset && turnEl.dataset.updateRun) return; // An update row's meta line is sender/preview/time, never rewritten
	    const meta = turnEl.querySelector('.prompt-turn-meta');
	    if (!meta) return;
	    if (typeof S.MR.coalescePromptTurnToolActivity === 'function') {
	      S.MR.coalescePromptTurnToolActivity(turnEl);
	    }
	    const state = turn || turnEl._turnState || S.MR.emptyTurn(turnEl.dataset && turnEl.dataset.turnKey, 'turn');
	    turnEl._turnState = state;
	    // A `.prompt-turn-recency-badge` (Running/Latest) is a separate,
	    // session-running-derived affordance stream-view inserts independently
	    // of buildTurns' status (_refreshLatestPromptTurnStatus) — preserved
	    // across the rewrite instead of being wiped by it.
	    const recency = Array.from(meta.querySelectorAll ? meta.querySelectorAll('.prompt-turn-recency-badge') : []);
	    meta.innerHTML = P.browserPart2._turnBadgesHtml(state);
	    for (const badge of recency) meta.insertBefore(badge, meta.firstChild);
	    if (turnEl.__ctmAnswerPreview) S.MR.syncTurnAnswerPreview(turnEl, state);
	  };/* @split-end s0233 */
/* @split-statement s0239 */

	  // The Conversation tab's ONE turn node builder: it takes a Turn (MR.buildTurns output, from
	  // contract-v4 TurnRecords) and nothing else. A raw live event is not a turn; it enters the
	  // timeline store (mergeLiveRow) and reaches this function as part of its turn.
	  S.MR.createConversationTurn = function (turn, opts) {
	    opts = opts || {};
	    if (!P.browserPart3._looksLikeTurn(turn)) throw new TypeError('createConversationTurn takes a Turn from MR.buildTurns'); if (turn.updateRun && typeof SessionUpdateRuns !== 'undefined' && SessionUpdateRuns.createSessionUpdateTurnEl) return SessionUpdateRuns.createSessionUpdateTurnEl(turn, opts); // Compact collapsed update row
	    if (turn.kind === 'compaction') return S.MR.renderCompactionDivider(turn, opts);
	    const isSetup = turn.type === 'setup';
	    const el = document.createElement('section');
	    el.className = 'prompt-turn conversation-turn' + (isSetup ? ' setup-turn' : '');
	    el.setAttribute('role', 'article'); el.setAttribute('aria-label', S.MR.turnArticleLabel(turn)); // Conv view UX
	    el.dataset.turnKey = String(turn.key || (isSetup ? 'setup:' : 'turn:unknown'));
	    el.dataset.turnId = turn.v4 ? String(turn.turnId) : (isSetup ? 'setup' : ('prompt-' + ((turn.prompt && turn.prompt.parentUuid) || Date.now())));
	    if (turn.v4 && turn.ordinal !== null && turn.ordinal !== undefined) el.dataset.ordinal = String(turn.ordinal);
	    if (!isSetup && turn.prompt && turn.prompt.parentUuid) el.dataset.parentUuid = turn.prompt.parentUuid;
	    if (turn.prompt) P.browserPart3._stampRowIdentity(el, turn.prompt, turn);

	    const header = document.createElement('div');
	    header.className = 'prompt-turn-header';
	    header.setAttribute('role', 'button');
	    header.setAttribute('tabindex', '0');
	    header.setAttribute('aria-expanded', opts.expanded ? 'true' : 'false');

	    const chev = document.createElement('span');
	    chev.className = 'prompt-turn-chevron';
	    chev.textContent = '▶';
	    const main = document.createElement('div');
	    main.className = 'prompt-turn-head-main';
	    if (isSetup) {
	      const setupTitle = document.createElement('div');
	      setupTitle.className = 'prompt-turn-setup-title';
	      setupTitle.textContent = opts.setupLabel || 'Session setup and context';
	      main.appendChild(setupTitle);
	    } else if (turn.prompt) {
	      const role = turn.prompt.type || turn.prompt.role || 'user';
	      const promptEvt = { type: 'stream-event', data: Object.assign({}, turn.prompt, { type: role }), timestamp: turn.prompt.timestamp };
	      const promptEl = S.MR.renderConversationEvent(promptEvt);
	      if (promptEl) {
	        promptEl.classList.add('prompt-turn-prompt');
	        main.appendChild(promptEl);
	        // The Conv header shows the short time; the full time moves to its title.
	        // Gated on the Conv-only option, so the Review tab and the phone keep the full time.
	        const promptHead = opts.answerPreview ? promptEl.querySelector('.msg-header') : null;
	        const timeEl = promptHead ? promptHead.querySelector('.msg-time') : null;
	        const when = timeEl ? S.MR.formatTurnTime(turn.prompt.createdAtMs || turn.prompt.timestamp) : null;
	        if (when && when.short) { timeEl.textContent = when.short; timeEl.title = when.full; }
	      } else {
	        // The header is never empty; the beacon says why the prompt rendered to nothing.
	        main.appendChild(P.browserPart3._promptUnavailableEl(turn));
	        P.browserPart3._recordHeaderlessCard(promptEvt, role, turn, opts);
	      }
	    } else if (turn.v4 && !turn.provisional) {
	      // The server's index knows this turn has no prompt row at all (subagent/harness context
	      // only): not "Prompt unavailable" (that is for a prompt that exists but rendered null).
	      main.appendChild(P.browserPart3._contextHeaderEl(turn));
	    } else {
	      // A live answer that reached the store before its prompt row: say so, and say which.
	      main.appendChild(P.browserPart3._promptUnavailableEl(turn));
	      P.browserPart3._recordHeaderlessCard(null, 'user', turn, opts, turn.provisional ? 'prompt-pending' : 'prompt-missing');
	    }
	    const meta = document.createElement('div');
	    meta.className = 'prompt-turn-meta';
	    header.appendChild(chev);
	    header.appendChild(main);
	    header.appendChild(meta);

	    const body = document.createElement('div');
	    body.className = 'prompt-turn-response';
	    if (turn.elided) body.appendChild(S.MR.elidedRow(turn));
	    const childCount = P.browserPart3._populateConversationTurnBody(body, turn);
	    if (!isSetup) {
	      // A v4 record claims "nothing recorded" for zero entries, AND for entries that all
	      // rendered to nothing (system-only / empty text) unless the server elided some. Promptless
	      // Context turns claim it too.
	      const claimEmpty = turn.v4
	        ? (turn.entryCount === 0 || (!childCount && !turn.elided))
	        : (!!turn.prompt && !childCount && !turn.elided);
	      if (claimEmpty) body.appendChild(S.MR.createEmptyConversationTurnBody(turn, opts.ctx));
	    }
	    el.appendChild(header);
	    el.appendChild(body);
	    P.browserPart3._wirePromptTurnHeader(el, header);
	    S.MR.setPromptTurnExpanded(el, !!opts.expanded);
	    el._turnState = turn;
	    // Only the Conv view asks for the answer preview and records toggles.
	    if (opts.answerPreview && !isSetup) el.__ctmAnswerPreview = true;
	    if (opts.answerPreview && opts.sessionId) el.__ctmTurnChoiceSessionId = String(opts.sessionId);
	    S.MR.refreshPromptTurnMeta(el, turn);
	    return el;
	  };/* @split-end s0239 */
/* @split-statement s0241 */

	  // Compaction is a boundary, not a turn with no answer. Full-width divider
	  // "Context compacted · <time>" and, when the record carries the summary, a collapsed
	  // "Summary" disclosure holding it (markdown-rendered like an answer). Anything else the
	  // record holds (an answer or reasoning that followed the summary) stays visible under it.
	  S.MR.renderCompactionDivider = function (turn, opts) {
	    turn = turn || {};
	    opts = opts || {};
	    const el = document.createElement('section');
	    el.className = 'conversation-compaction';
	    el.dataset.turnKey = String(turn.key || 'turn:unknown');
	    el.dataset.turnId = String(turn.turnId || '');
	    el.dataset.kind = 'compaction';
	    if (turn.ordinal !== null && turn.ordinal !== undefined && Number.isFinite(Number(turn.ordinal))) el.dataset.ordinal = String(turn.ordinal);
	    const at = Number((turn.summary && turn.summary.createdAtMs) || (turn.prompt && turn.prompt.createdAtMs) || turn.startedAtMs) || 0;
	    const block = P.browserPart3._compactionBlock({ createdAtMs: at, text: turn.summary && turn.summary.text, truncated: turn.summary && turn.summary.truncated });
	    while (block.firstChild) el.appendChild(block.firstChild);
	    const extra = document.createElement('div');
	    extra.className = 'conversation-compaction-extra';
	    if (turn.elided) extra.appendChild(S.MR.elidedRow(turn));
	    const rest = {
	      _order: (turn._order || []).filter(entry => !(entry.type === 'context'
	        && (entry.record.provenance === 'local_command' || entry.record.provenance === 'compaction'))),
	    };
	    P.browserPart3._populateConversationTurnBody(extra, rest, turn);
	    if (extra.children.length) el.appendChild(extra);
	    el._turnState = turn;
	    return el;
	  };/* @split-end s0241 */
/* @split-statement s0243 */

	  // The one owner of the empty-body copy. `turn` is optional (legacy callers).
	  S.MR.createEmptyConversationTurnBody = function (turn, ctx) {
	    const empty = document.createElement('div');
	    empty.className = 'prompt-turn-empty';
	    let text = S._PLACEHOLDER_TEXT.emptyBody;
	    if (turn && turn.v4) {
	      const latestId = ctx && ctx.latestTurnId != null ? String(ctx.latestTurnId) : null;
	      const isLatest = latestId != null && turn.key === 'turn:' + latestId;
	      if (isLatest && (turn.generating || (ctx && ctx.runtimeLive))) {
	        text = S._PLACEHOLDER_TEXT.running;
	        empty.classList.add('running');
	      } else if (latestId != null && !isLatest && !(ctx && ctx.importState === 'store_behind')) {
	        // A non-latest prompt with nothing after it: the queued-second-prompt case, whose answer
	        // belongs to the next prompt. Not a dropped response.
	        text = S._PLACEHOLDER_TEXT.noSeparateResponse;
	        empty.classList.add('dim');
	      }
	    }
	    empty.textContent = text;
	    return empty;
	  };/* @split-end s0243 */
/* @split-statement s0247 */

  // Attach to BOTH window (browser) and globalThis (node tests). In browsers
  // these are the same object so the double-write is harmless; in node tests
  // the harness fakes a `window` distinct from `globalThis`, and stream-view.js
  // resolves `MR` as a bareword (→ globalThis), so both must be set.
  if (typeof window !== 'undefined') window.MR = S.MR;/* @split-end s0247 */
/* @split-statement s0248 */
  if (typeof globalThis !== 'undefined') globalThis.MR = S.MR;/* @split-end s0248 */
/* @split-statement s0249 */
  if (typeof S.__module !== 'undefined' && S.__module.exports) {
    S.__module.exports = S.MR;
  }/* @split-end s0249 */

})(globalThis.__MessageRendererCore);
/* @split-body-tail-begin */
/* @split-body-tail-end */
