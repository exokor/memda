/* @split-preamble-begin */'use strict';
/**
 * message-renderer.js — shared renderer for the Review page and the
 * active session's Conversation tab.
 *
 * Goal: extract identical-behavior code from index.html and
 * stream-view.js into one module. NO behavior change. The Review page
 * still gets HTML strings (chunked + DOMPurify-sanitized into innerHTML),
 * the Conversation tab still gets DOM elements (event listeners attached
 * directly). Later phases evolve toward parity.
 *
 * Public API on window.MR:
 *   - formatMsgText(text)               — markdown + tool-badge HTML
 *   - classifyMessage(m, stripped, isToolOnly) — 'key'|'normal'|'self-thought'|'summary'|'memda-error'
 *   - renderReviewMsg(m, i, msgType?)   — Review row HTML string
 *   - renderSelfThoughtMsg(m, i, stripped) — single-self-thought collapsed group HTML
	 *   - renderSelfThoughtItem(m, i, stripped) — inner item inside a multi-step thought-group
 *   - groupMessages(messages)           — pre-render grouping for Review
 *   - renderGroup(g)                    — render one group from groupMessages
 *   - buildTurns(records, ctx)          — the ONE turn builder (records → Turn[])
 *   - renderReviewTurn(turn)            — turn HTML string (a v4 turn = createConversationTurn markup; row form serves mobile)
	 *   - _buildCollapsible(label, color, preview, bodyEl) — Conversation tab DOM helper
	 *   - renderConversationEvent(evt)      — Conversation row DOM element
	 *   - createConversationTurn(turn, opts) — Conversation prompt-turn DOM, consumes a Turn
	 *   - refreshConversationActivityGroup(group) — recompute grouped tool UI
	 *   - refreshConversationSystemGroup(group) — recompute grouped system UI
	 *
 * Depends on global escHtml (defined in index.html). Since the renderer
 * functions are only invoked AFTER the page's body scripts run, escHtml
 * is available at call time even though message-renderer.js loads first.
 */
/* @split-preamble-end */
// Split browser core v2; plan lint/split-plans/packages-ctm-public-js-message-renderer.json
globalThis.__MessageRendererCore = { S: Object.create(null), parts: Object.create(null) };
if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.__MessageRendererCore;
/* @split-trailer-begin */
/* @split-trailer-end */
