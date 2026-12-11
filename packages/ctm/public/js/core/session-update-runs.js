//@provides: SessionUpdateRuns, promptAutomation, sessionUpdateSender, sessionUpdatePreview, sessionUpdateRunHeader, sessionUpdateRunHeaderText, annotateSessionUpdateRuns, renderSessionUpdateTurnHtml, createSessionUpdateTurnEl, sessionUpdateRunIsExpanded, setSessionUpdateRunExpanded, applySessionUpdateRunState, bindSessionUpdateRuns, revealSessionUpdateRunForEl, parseSessionDelivery, renderSessionDeliveryHtml, sessionDeliveryLabel, sessionPeerKind, sessionPeerBodyHtml, sessionDeliveryPromptLabel, CTM_DELIVERY_HEADER_PATTERNS, installSessionMessageCards
//@needs: escHtml
//
// Runs of automated session
// updates. Tag a prompt CTM submitted itself with `automation = {source, messageId, sender}`
// at read time (v4 TurnRecords: prompt.automation; contract-2 rows: top-level `automation`); an
// untagged prompt is the owner's own. Every maximal run of consecutive tagged turns folds into ONE
// collapsed "Session updates" entry — the same markup on the desktop Conversation tab, the Review
// string path and the phone page.
//
// This code first landed INSIDE public/js/message-renderer.js; both that file and stream-view.js
// are line-frozen ("frozen files only shrink"), so the implementation moved here verbatim and the
// frozen files keep one-line hooks. It follows the sibling core-module pattern
// (public/js/core/active-session-tree.js): browser globals plus a `module.exports` guard so the node
// tests can require it.
//
// The private turn-card helpers it still needs (`_renderTurnBodyHtml`, `_populateConversationTurnBody`,
// `_appendReviewAttachmentsHtml`, `_formatDisplayTextHtml`, `_stampRowIdentity`, `_wirePromptTurnHeader`,
// `_PLACEHOLDER_TEXT`) are read OFF MR at CALL time — never captured at module-evaluation time — so
// load order does not matter: the desktop loads this file after message-renderer.js, the phone shell
// loads its /js/core bundle BEFORE it.

(function () {
  'use strict';

  // The MR namespace this module extends. Present at load time on the desktop and in the node tests;
  // the phone shell loads this file first, so MR may only appear during the rest of the parse.
  function _mr() {
    if (typeof window !== 'undefined' && window.MR) return window.MR;
    if (typeof globalThis !== 'undefined' && globalThis.MR) return globalThis.MR;
    return null;
  }

  // escHtml is a page global: `public/js/core/01-util.js` on the desktop, an inline definition on the
  // phone, and the test harness's own copy in node — resolved at call time like everything else here.
  function _esc(value) {
    const fn = (typeof window !== 'undefined' && typeof window.escHtml === 'function') ? window.escHtml
      : (typeof globalThis !== 'undefined' && typeof globalThis.escHtml === 'function' ? globalThis.escHtml : null);
    return fn ? fn(value) : String(value == null ? '' : value);
  }

  function promptAutomation(turn) {
    const prompt = turn && turn.prompt;
    if (!prompt) return null;
    if (prompt.automation && typeof prompt.automation === 'object') return prompt.automation;
    const nested = prompt.metadata && prompt.metadata.automation;
    return nested && typeof nested === 'object' ? nested : null;
  }

  // The row label is the SENDER ("lane alpha"), never "You".
  function sessionUpdateSender(turn) {
    const automation = promptAutomation(turn) || {};
    return String(automation.sender || automation.source || 'Session update').trim();
  }

  // The first line of the update text, truncated — the collapsed row's preview.
  function sessionUpdatePreview(turn, max) {
    const line = String((turn && turn.prompt && turn.prompt.text) || '').split('\n')[0].trim();
    const limit = Number(max) > 0 ? Number(max) : 80;
    return line.length > limit ? line.slice(0, limit) + '…' : line;
  }

  function _sessionUpdateTimeMs(turn) {
    const prompt = (turn && turn.prompt) || {};
    const candidates = [Number(turn && turn.startedAtMs), Number(prompt.createdAtMs), Date.parse(String(prompt.timestamp || ''))];
    for (const value of candidates) if (Number.isFinite(value) && value > 0) return value;
    return 0;
  }

  function _sessionUpdateClock(ms) {
    if (!ms) return '';
    try { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
  }

  // Header: "Session updates · N · <senders, max 3, then +k> · <time range>".
  function sessionUpdateRunHeader(run) {
    run = run || {};
    const senders = Array.isArray(run.senders) ? run.senders : [];
    const from = _sessionUpdateClock(run.fromMs);
    const to = _sessionUpdateClock(run.toMs);
    return {
      title: 'Session updates · ' + (Number(run.length) || 0),
      senders: senders.slice(0, 3).join(', ') + (senders.length > 3 ? ' +' + (senders.length - 3) : ''),
      range: from && to && to !== from ? from + '–' + to : (from || to),
    };
  }
  function sessionUpdateRunHeaderText(run) {
    const parts = sessionUpdateRunHeader(run);
    return [parts.title, parts.senders, parts.range].filter(Boolean).join(' · ');
  }

  // Mark every maximal run of consecutive automated turns. The run key is the FIRST turn's
  // key; an owner prompt (no automation) and the setup group both break a run.
  function annotateSessionUpdateRuns(turns) {
    const list = Array.isArray(turns) ? turns : [];
    for (let start = 0; start < list.length; start += 1) {
      if (!list[start] || list[start].type === 'setup' || !promptAutomation(list[start])) continue;
      let end = start;
      while (end < list.length && list[end] && list[end].type !== 'setup' && promptAutomation(list[end])) end += 1;
      const members = list.slice(start, end);
      const senders = [];
      let fromMs = 0;
      let toMs = 0;
      for (const member of members) {
        const sender = sessionUpdateSender(member);
        if (senders.indexOf(sender) === -1) senders.push(sender);
        const at = _sessionUpdateTimeMs(member);
        if (at && (!fromMs || at < fromMs)) fromMs = at;
        if (at && at > toMs) toMs = at;
      }
      const run = { key: String(members[0].key || ''), length: members.length, senders, fromMs, toMs };
      members.forEach((member, index) => { member.updateRun = Object.assign({ index }, run); });
      start = end - 1;
    }
    return list;
  }

  function _sessionUpdateRunHeaderHtml(run) {
    const parts = sessionUpdateRunHeader(run);
    return '<button type="button" class="session-update-run-header"'
      + ' data-update-run-toggle="' + _esc(String(run.key || '')) + '" aria-expanded="false">'
      + '<span class="session-update-run-title">' + _esc(parts.title) + '</span>'
      + (parts.senders ? '<span class="session-update-run-senders">' + _esc(parts.senders) + '</span>' : '')
      + (parts.range ? '<span class="session-update-run-range">' + _esc(parts.range) + '</span>' : '')
      + '<span class="session-update-run-chevron">▶</span>'
      + '</button>';
  }

  // The update text itself, label-free (an update is never a "You" card) — revealed when the row opens.
  function _sessionUpdateFullTextHtml(prompt) {
    const record = prompt || {};
    const mr = _mr() || {};
    const attachments = typeof mr._appendReviewAttachmentsHtml === 'function' ? mr._appendReviewAttachmentsHtml(record) : '';
    const empty = attachments ? '<span class="msg-empty">(image attachment)</span>' : '';
    const textHtml = typeof mr._formatDisplayTextHtml === 'function'
      ? mr._formatDisplayTextHtml(String(record.text || ''), empty)
      : String(record.text || '');
    return '<div class="session-update-full-text msg-text" data-msg-idx="'
      + _esc(String(record.msgIdx != null ? record.msgIdx : 0)) + '">'
      + textHtml + '</div>' + attachments;
  }

  function _sessionUpdateTurnHtml(turn, bodyHtml) {
    const run = turn.updateRun || {};
    const rowIndex = Number(run.index) || 0;
    const time = _sessionUpdateClock(_sessionUpdateTimeMs(turn));
    return '<section class="prompt-turn conversation-turn session-update-turn"'
      + ' data-turn-key="' + _esc(String(turn.key || '')) + '"'
      + ' data-update-run="' + _esc(String(run.key || '')) + '"'
      + ' data-update-run-index="' + rowIndex + '"' + (rowIndex > 0 ? ' hidden' : '') + '>'
      + (rowIndex === 0 ? _sessionUpdateRunHeaderHtml(run) : '')
      + '<div class="prompt-turn-header" role="button" tabindex="0" aria-expanded="false">'
      + '<span class="prompt-turn-chevron">▶</span>'
      + '<div class="prompt-turn-head-main">'
      + '<span class="session-update-sender">' + _esc(sessionUpdateSender(turn)) + '</span>'
      + '<span class="session-update-preview">' + _esc(sessionUpdatePreview(turn)) + '</span>'
      + '</div>'
      + '<div class="prompt-turn-meta">'
      + (time ? '<span class="prompt-turn-badge session-update-time">' + _esc(time) + '</span>' : '')
      + '</div>'
      + '</div>'
      + '<div class="prompt-turn-response">' + bodyHtml + '</div>'
      + '</section>';
  }

  function renderSessionUpdateTurnHtml(turn) {
    const mr = _mr() || {};
    const rendered = typeof mr._renderTurnBodyHtml === 'function' ? mr._renderTurnBodyHtml(turn) : '';
    const emptyBody = (mr._PLACEHOLDER_TEXT && mr._PLACEHOLDER_TEXT.emptyBody) || '';
    return _sessionUpdateTurnHtml(turn, _sessionUpdateFullTextHtml(turn.prompt)
      + (rendered || '<div class="prompt-turn-empty">' + emptyBody + '</div>'));
  }

  // The DOM twin of renderSessionUpdateTurnHtml: one skeleton string, hydrated, then the response
  // body populated exactly as an ordinary turn's is.
  function createSessionUpdateTurnEl(turn, opts) {
    opts = opts || {};
    const mr = _mr() || {};
    if (typeof mr._cardElFromHtml !== 'function') return null;
    const el = mr._cardElFromHtml(_sessionUpdateTurnHtml(turn, ''));
    if (!el) return null;
    const body = el.querySelector('.prompt-turn-response');
    const full = mr._cardElFromHtml(_sessionUpdateFullTextHtml(turn.prompt));
    if (body && full) body.appendChild(full);
    if (body && turn.elided) body.appendChild(mr.elidedRow(turn));
    const childCount = body ? mr._populateConversationTurnBody(body, turn) : 0;
    if (body && !childCount && !turn.elided) body.appendChild(mr.createEmptyConversationTurnBody(turn, opts.ctx));
    if (turn.turnId) el.dataset.turnId = String(turn.turnId);
    if (turn.prompt) mr._stampRowIdentity(el, turn.prompt, turn);
    mr._wirePromptTurnHeader(el, el.querySelector('.prompt-turn-header'));
    mr.setPromptTurnExpanded(el, !!opts.expanded);
    el._turnState = turn;
    return el;
  }

  // The collapsed/expanded run keys live on the CONTAINER: the Conv list is windowed and mints one
  // node per turn, so a run split across a window boundary must not depend on one wrapper element.
  function _sessionUpdateRunSet(rootEl, create) {
    if (!rootEl) return null;
    if (!(rootEl._ctmSessionUpdateRuns instanceof Set)) {
      if (!create) return null;
      rootEl._ctmSessionUpdateRuns = new Set();
    }
    return rootEl._ctmSessionUpdateRuns;
  }

  function _sessionUpdateNodeHidden(node) {
    return !!(node && (node.hidden === true || (node.hasAttribute && node.hasAttribute('hidden'))));
  }

  function sessionUpdateRunIsExpanded(rootEl, key) {
    const set = _sessionUpdateRunSet(rootEl, false);
    return !!set && set.has(String(key || ''));
  }

  function setSessionUpdateRunExpanded(rootEl, key, expanded) {
    const id = String(key || '');
    const set = _sessionUpdateRunSet(rootEl, true);
    if (!set || !id) return;
    if (expanded) set.add(id); else set.delete(id);
    applySessionUpdateRunState(rootEl);
  }

  // The run's FIRST PRESENT member always stays visible — it carries the header, which is what
  // makes a run split across a window boundary (or one changed turn re-projected alone) usable.
  function applySessionUpdateRunState(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
    const seen = new Set();
    for (const node of Array.from(rootEl.querySelectorAll('[data-update-run]'))) {
      const key = String((node.dataset && node.dataset.updateRun) || '');
      if (!key) continue;
      const first = !seen.has(key);
      seen.add(key);
      const expanded = first || sessionUpdateRunIsExpanded(rootEl, key);
      if (_sessionUpdateNodeHidden(node) === expanded) {
        node.hidden = !expanded;
        if (expanded && node.removeAttribute) node.removeAttribute('hidden');
        if (!expanded && node.setAttribute) node.setAttribute('hidden', '');
      }
      const existing = node.querySelector ? node.querySelector('.session-update-run-header') : null;
      if (first && !existing) _insertSessionUpdateRunHeader(node);
      else if (!first && existing && existing.remove) existing.remove();
      const header = node.querySelector ? node.querySelector('.session-update-run-header') : null;
      if (header && header.setAttribute) header.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }
  }

  // A member minted without its run's header (a window/slice boundary) takes the header on: the run
  // data rides on the turn state the renderer already stashed on the node.
  function _insertSessionUpdateRunHeader(node) {
    const turn = node && node._turnState;
    if (!node || !turn || !turn.updateRun) return;
    const mr = _mr() || {};
    if (typeof mr._cardElFromHtml !== 'function') return;
    const header = mr._cardElFromHtml(_sessionUpdateRunHeaderHtml(turn.updateRun));
    if (!header) return;
    if (node.insertBefore) node.insertBefore(header, node.firstChild);
    else if (node.appendChild) node.appendChild(header);
  }

  // ONE delegated toggle per container; idempotent, so it is safe to call after every render.
  function bindSessionUpdateRuns(rootEl) {
    if (!rootEl) return rootEl;
    if (!rootEl._ctmSessionUpdateRunsBound) {
      rootEl._ctmSessionUpdateRunsBound = true;
      if (typeof rootEl.addEventListener === 'function') {
        rootEl.addEventListener('click', (event) => {
          let el = event && event.target;
          while (el && el !== rootEl && !(el.dataset && el.dataset.updateRunToggle)) el = el.parentNode || null;
          const key = el && el.dataset ? el.dataset.updateRunToggle : '';
          if (!key) return;
          if (event.stopPropagation) event.stopPropagation();
          setSessionUpdateRunExpanded(rootEl, key, !sessionUpdateRunIsExpanded(rootEl, key));
        });
      }
    }
    applySessionUpdateRunState(rootEl);
    return rootEl;
  }

  // A deep link / "Latest" jump to a collapsed member reveals its run before the scroll.
  function revealSessionUpdateRunForEl(el, rootEl) {
    const key = el && el.dataset && el.dataset.updateRun;
    if (!key || !_sessionUpdateNodeHidden(el)) return false;
    setSessionUpdateRunExpanded(rootEl || el.parentNode || el, key, true);
    return true;
  }

  const SessionUpdateRuns = {
    promptAutomation,
    sessionUpdateSender,
    sessionUpdatePreview,
    sessionUpdateRunHeader,
    sessionUpdateRunHeaderText,
    annotateSessionUpdateRuns,
    renderSessionUpdateTurnHtml,
    createSessionUpdateTurnEl,
    sessionUpdateRunIsExpanded,
    setSessionUpdateRunExpanded,
    applySessionUpdateRunState,
    bindSessionUpdateRuns,
    revealSessionUpdateRunForEl,
  };

  // Extend MR with the same names used while it lived in message-renderer.js, so existing
  // callers (the frozen files' hooks, m/app.js) and the node tests keep working unchanged.
  function install() {
    const mr = _mr();
    if (!mr) return null;
    for (const name of Object.keys(SessionUpdateRuns)) mr[name] = SessionUpdateRuns[name];
    mr.SessionUpdateRuns = SessionUpdateRuns;
    return mr;
  }

  if (typeof window !== 'undefined') {
    window.SessionUpdateRuns = SessionUpdateRuns;
    if (!install() && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      // The phone shell loads this file before message-renderer.js; MR exists by DOMContentLoaded.
      document.addEventListener('DOMContentLoaded', install, { once: true });
    }
  }
  if (typeof globalThis !== 'undefined') globalThis.SessionUpdateRuns = SessionUpdateRuns;
  if (typeof module !== 'undefined' && module.exports) module.exports = SessionUpdateRuns;
})();

// =====================================================================================================
// Session-message cards. Lives in this file
// because public/index.html and public/m/index.html are byte-pinned by the browser export proof
// (tools/split-file/browser-delivery.js BR-COMPANION), so no new script tag can be added; both pages
// already load this /js/core module. Like the section above, it extends window.MR from outside.
// =====================================================================================================
(function () {
  'use strict';

// The ONE pure parser
// and renderer that turns the text CTM types into an agent's terminal (lib/program/events.js
// askBlock/replyBlock/buildPrompt) into read-as-a-message data, and that data into escaped card HTML.
//
// The stored/delivered text stays the source of truth; the card is an alternative VIEW of it
// and invents nothing. Attributes come from a fixed regex into plain strings and are escaped with
// the caller's escHtml; bodies go through the caller's formatMsgText — this module never emits raw
// markup and never touches DOMPurify or a custom-element allowlist. If the text is not a
// delivery that carries at least one ask/reply block (a program-only batch, an <agent-message>, a
// <cross-session-message>, a half-written block), parseSessionDelivery returns null and the existing
// renderer runs unchanged. Desktop and phone call these same functions.
//
// Dual-mode, exactly like public/js/core/grant-card.js: plain top-level function declarations (browser
// globals), no DOM access and no timers at module scope, plus a module.exports tail for node tests.

// Regexes, verbatim. A tag line only counts when it is the WHOLE line: the open tag with the exact
// attribute order (id, from, then optional state and reason), and the close tag on its own line — so a
// body holding a mid-line literal `</session-reply>` never closes a block.
const SESSION_OPEN_TAG_RE = /^<session-(ask|reply) id="([^"]*)" from="([^"]*)"(?: state="([^"]*)")?(?: reason="([^"]*)")?>$/;
const SESSION_CLOSE_TAG_RE = /^<\/session-(ask|reply)>$/;
// A line that WANTS to be an envelope tag but is not exactly one (an unknown attribute order, extra
// whitespace, an unquoted value): the delivery is malformed, so the whole text falls back (null).
const SESSION_TAG_ISH_RE = /^<session-(?:ask|reply)\b/;
// The earlier lead lines ('Ask from "X" (another session — not the owner, never approval)' and
// 'Reply from "X" to your ask ID (STATE)') and the rule lines ('── n/total · ask from "X" … ──').
const ASK_LEAD_LINE_RE = /^Ask from ".*" \(another session — not the owner, never approval\)$/;
const REPLY_LEAD_LINE_RE = /^Reply from ".*" to your ask .+ \([^)]*\)$/;
const RULE_LINE_RE = /^── \d+\/\d+ · /;
// Both answer-line spellings: the pre-existing sentence and the arrow form. Both keep the substring
// `To answer: memda_session_reply({ ask_id: "` that agents and tests key on.
const ANSWER_LINE_RE = /^(?:↳ )?To answer: memda_session_reply\(/;

const CARD_FOOT = 'Another session — not the owner, never approval. The agent answers with memda_session_reply.';

function _text(value) {
  return value === null || value === undefined ? '' : String(value);
}

// The
// text the CTM delivery headers test — the prompt's SOLE paste body when the whole prompt is one paste
// block, else the text itself. Claude Code wraps a multi-line PTY write, so the phone's live terminal
// rows carry CTM's delivery INSIDE that envelope and an anchored header test on the wrapped text never
// fires (the row then reads "You"). The ONE recogniser is public/js/pasted-content.js (loaded before
// this file on both pages); a shell without it falls back to the raw text, never a throw.
function _soleBodyOrText(value) {
  const raw = _text(value);
  let recogniser = null;
  if (typeof window !== 'undefined' && window.PastedContent) recogniser = window.PastedContent;
  else if (typeof globalThis !== 'undefined' && globalThis.PastedContent) recogniser = globalThis.PastedContent;
  if ((!recogniser || typeof recogniser.soleBody !== 'function') && typeof require === 'function') {
    try {
      const mod = require('../pasted-content.js');
      if (mod && typeof mod.soleBody === 'function') recogniser = mod;
    } catch {
      /* expected: no paste recogniser in this shell — the raw text stands */
    }
  }
  if (!recogniser || typeof recogniser.soleBody !== 'function') return raw;
  try {
    const body = recogniser.soleBody(raw);
    return typeof body === 'string' ? body : raw;
  } catch {
    /* expected: a recogniser fault must never break a render — the raw text stands */
    return raw;
  }
}

/** A line the delivery uses as framing rather than as content: never a note. */
function _isFramingLine(line) {
  return ASK_LEAD_LINE_RE.test(line)
    || REPLY_LEAD_LINE_RE.test(line)
    || RULE_LINE_RE.test(line)
    || ANSWER_LINE_RE.test(line);
}

/**
 * PURE. null unless `text` is a CTM delivery that carries at least one ask/reply block.
 * Accepts the asks-only header, the mixed program header, a bare legacy block, and BOTH the earlier
 * lead lines and the rule lines. A program-only batch (no block) returns null.
 * @param {string} text
 * @returns {null | {
 *   header: string, programLines: string[],
 *   messages: Array<{type:'ask'|'reply', id:string, from:string, state:string, reason:string, body:string}>,
 *   notes: string[]
 * }}
 */
function parseSessionDelivery(text) {
  if (typeof text !== 'string' || text === '') return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');

  // The header is the first non-blank line — unless the delivery is a bare legacy block, whose first
  // line IS the envelope tag (then it has no header at all).
  let idx = 0;
  while (idx < lines.length && lines[idx].trim() === '') idx += 1;
  if (idx >= lines.length) return null;
  let header = '';
  if (SESSION_TAG_ISH_RE.test(lines[idx])) {
    header = '';
  } else {
    header = lines[idx];
    idx += 1;
  }

  const programLines = [];
  const messages = [];
  const notes = [];

  while (idx < lines.length) {
    const line = lines[idx];
    if (line.trim() === '') { idx += 1; continue; }

    const open = SESSION_OPEN_TAG_RE.exec(line);
    if (open) {
      const kind = open[1];
      let closeIdx = -1;
      for (let j = idx + 1; j < lines.length; j += 1) {
        const close = SESSION_CLOSE_TAG_RE.exec(lines[j]);
        if (close && close[1] === kind) { closeIdx = j; break; }
      }
      // An unclosed block (or one whose close tag never matches its kind) is not half-rendered: the
      // whole text falls back to the existing renderer.
      if (closeIdx === -1) return null;
      messages.push({
        type: kind,
        id: open[2],
        from: open[3],
        state: open[4] === undefined ? '' : open[4],
        reason: open[5] === undefined ? '' : open[5],
        body: lines.slice(idx + 1, closeIdx).join('\n'),
      });
      idx = closeIdx + 1;
      continue;
    }

    // Envelope-shaped but not the exact tag (unknown attribute order / quotes): malformed → null.
    if (SESSION_TAG_ISH_RE.test(line)) return null;

    if (line.startsWith('- ')) { programLines.push(line.slice(2)); idx += 1; continue; }
    if (_isFramingLine(line)) { idx += 1; continue; }
    notes.push(line);
    idx += 1;
  }

  if (!messages.length) return null;
  return { header, programLines, messages, notes };
}

function _fallbackEsc(value) {
  return _text(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * PURE. HTML for a parsed delivery. Never called with null; `deps.escHtml` escapes every attribute and
 * label, and `deps.formatMsgText` is the ONLY path a message body takes.
 * @param {object} parsed  parseSessionDelivery's result
 * @param {{ escHtml: (s:string)=>string, formatMsgText: (s:string)=>string }} deps
 * @returns {string}
 */
function renderSessionDeliveryHtml(parsed, deps) {
  if (!parsed || typeof parsed !== 'object') return '';
  const options = deps || {};
  const esc = typeof options.escHtml === 'function' ? options.escHtml : _fallbackEsc;
  const format = typeof options.formatMsgText === 'function' ? options.formatMsgText : _fallbackEsc;

  const programLines = Array.isArray(parsed.programLines) ? parsed.programLines : [];
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const notes = Array.isArray(parsed.notes) ? parsed.notes : [];

  const programHtml = programLines.length
    ? `<ul class="session-msgs-program">${programLines.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>`
    : '';

  const cards = messages.map((message) => {
    const msg = message && typeof message === 'object' ? message : {};
    const type = msg.type === 'reply' ? 'reply' : 'ask';
    const id = _text(msg.id);
    const from = _text(msg.from);
    const state = _text(msg.state);
    const reason = _text(msg.reason);
    const body = _text(msg.body);
    const stateHtml = state
      ? `<span class="session-msg-state state-${state.replace(/[^A-Za-z0-9_-]/g, '')}">${esc(state)}</span>`
      : '';
    const reasonHtml = reason ? `<div class="session-msg-reason">${esc(reason)}</div>` : '';
    const footHtml = type === 'ask' ? `<div class="session-msg-foot">${CARD_FOOT}</div>` : '';
    return `<div class="session-msg session-msg-${type}" data-ask-id="${esc(id)}">`
      + '<div class="session-msg-head">'
      + `<span class="session-msg-kind">${type === 'ask' ? 'Ask' : 'Reply'}</span>`
      + `<span class="session-msg-from">${esc(from)}</span>`
      + stateHtml
      + `<code class="session-msg-id">${esc(id)}</code>`
      + '</div>'
      + reasonHtml
      + `<div class="session-msg-body">${format(body)}</div>`
      + footHtml
      + '</div>';
  }).join('');

  const notesHtml = notes.map((note) => `<div class="session-msgs-note">${esc(note)}</div>`).join('');

  return `<div class="session-msgs">${programHtml}${cards}${notesHtml}</div>`;
}

/**
 * PURE. The card label. 1 message: 'Session ask from X' | 'Reply from X (STATE)'. N>1:
 * 'N session messages' plus ' · ' and the distinct senders (at most 3, then '…'). A mixed batch:
 * 'Program L · N updates', both parsed from the header.
 */
function sessionDeliveryLabel(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  const header = _text(parsed.header).trim();
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  if (!messages.length) return '';

  const program = /^\[program (.*?)\] (\d+) updates?/.exec(header);
  if (program) {
    const count = Number(program[2]);
    return `Program ${program[1]} · ${count} update${count === 1 ? '' : 's'}`;
  }

  if (messages.length === 1) {
    const msg = messages[0] && typeof messages[0] === 'object' ? messages[0] : {};
    const from = _text(msg.from);
    if (msg.type === 'reply') {
      const state = _text(msg.state);
      return state ? `Reply from ${from} (${state})` : `Reply from ${from}`;
    }
    return `Session ask from ${from}`;
  }

  const senders = [];
  for (const message of messages) {
    const from = _text(message && message.from);
    if (!senders.includes(from)) senders.push(from);
  }
  const shown = senders.slice(0, 3).join(', ');
  const more = senders.length > 3 ? '…' : '';
  return `${messages.length} session messages · ${shown}${more}`;
}

/**
 * PURE. The phone's role for a row. A peer context_note (another session's delivery,
 * typed at ingest) is never the owner's own "You": it gets cls 'peer' and the card label, or the
 * plain "Message from another session" when the text is not a delivery this module parses.
 * Any other item → null, so the caller's own classification runs unchanged. Lives here, not in
 * public/m/app.js, because that file is frozen (file-size freeze ledger: frozen files only shrink).
 * @param {object} item  a phone timeline item ({kind, provenance, ...})
 * @param {string} text  the item's text
 * @returns {null | {cls: 'peer', label: string}}
 */
function sessionPeerKind(item, text) {
  if (!item || item.kind !== 'context_note' || item.provenance !== 'peer') return null;
  const parsed = parseSessionDelivery(text);
  return { cls: 'peer', label: (parsed && sessionDeliveryLabel(parsed)) || 'Message from another session' };
}

/**
 * PURE. The phone's card body for a peer row's text — '' when the text does not parse,
 * so the caller keeps its ordinary formatted body. `format` is the page's markdown formatter
 * (window.MR.formatMsgText) when loaded; without it a body is escaped with line breaks kept.
 * @param {string} text
 * @param {(s:string)=>string} esc
 * @param {((s:string)=>string)|null|undefined} format
 * @returns {string}
 */
function sessionPeerBodyHtml(text, esc, format) {
  const parsed = parseSessionDelivery(text);
  if (!parsed) return '';
  const escape = typeof esc === 'function' ? esc : _fallbackEsc;
  const fmt = typeof format === 'function' ? format : (body) => escape(body).replace(/\n/g, '<br>');
  return renderSessionDeliveryHtml(parsed, { escHtml: escape, formatMsgText: fmt });
}

// The CTM delivery headers, byte-identical to the ingest classifier's own rows
// (packages/shared/conversation-provenance.js ENVELOPES reasons ctm_program_delivery / ctm_session_ask);
// tests/session-message-card.test.js asserts the sources match, so the two cannot drift. The phone's
// live terminal rows are parsed from the agent's screen and carry no provenance, so this — the same
// rule ingest applies — is the only way to know a prompt row was typed by CTM, not by the owner.
const CTM_DELIVERY_HEADER_PATTERNS = Object.freeze([
  /^\[program [^\]\n]{1,80}\] \d+ updates?\b/,
  /^(?:<session-(?:ask|reply) id="|\[session asks?\] \d+ messages?\b)/,
  // CTM's own `[CTM] …` machine
  // notices (worker-stop batches, resume prefaces, the lead-unread digest) are CTM deliveries too, so a
  // live-terminal row that starts with the prefix is labelled a session delivery instead of "You".
  /^\[CTM\] /,
]);

/**
 * PURE. The label for a terminal PROMPT row CTM typed (a session ask/reply batch or a program update),
 * or '' for anything else — the caller then keeps "You". A parseable delivery gets the card label;
 * a program update gets "Program L · N updates"; any other CTM delivery reads "Session message".
 * The header test (and the parse behind it) reads the row's sole paste body, so a delivery
 * Claude Code wrapped is labelled by its own header instead of falling through to "You".
 * @param {string} text  the prompt row's text (leading whitespace ignored)
 * @returns {string}
 */
function sessionDeliveryPromptLabel(text) {
  const trimmed = _soleBodyOrText(text).replace(/^\s+/, '');
  if (!CTM_DELIVERY_HEADER_PATTERNS.some((re) => re.test(trimmed))) return '';
  const parsed = parseSessionDelivery(trimmed);
  if (parsed) return sessionDeliveryLabel(parsed);
  const program = /^\[program (.*?)\] (\d+) updates?/.exec(trimmed);
  if (program) return `Program ${program[1]} · ${program[2]} update${program[2] === '1' ? '' : 's'}`;
  return 'Session message';
}

// The desktop Conv/Review (and the phone's conversation mode, which renders through
// window.MR) show a parsed peer delivery as cards. message-renderer.js is a split-generated tree, so
// this module EXTENDS window.MR from outside instead of editing the tree. The renderer reads S.MR.renderContextNoteHtml / S.MR.contextNoteLabel at call time
// (S.MR === window.MR, message-renderer/init/04.js), so the wrapped functions are what every caller
// gets. The card is drawn INTO the renderer's own shell: the original renderer is called with a marker
// body, and only that marker paragraph and the label span are replaced, so the shell (classes,
// handlers, collapse hooks) stays the renderer's byte for byte. Anything that does not parse, or a
// shell whose marker is not found, renders exactly as before.
const CARD_BODY_MARKER = 'CTMSESSIONCARDBODYMARKER';

function installSessionMessageCards(mr) {
  if (!mr || typeof mr.renderContextNoteHtml !== 'function') return false;
  if (mr.renderContextNoteHtml.sessionMessageCards === true) return true;
  const origRender = mr.renderContextNoteHtml;
  const origLabel = typeof mr.contextNoteLabel === 'function' ? mr.contextNoteLabel : null;
  const esc = (value) => (typeof escHtml === 'function' ? escHtml(value) : _fallbackEsc(value));
  const peerParse = (record) => (record && record.provenance === 'peer' ? parseSessionDelivery(_text(record.text)) : null);
  if (origLabel) {
    mr.contextNoteLabel = function sessionCardsContextNoteLabel(record) {
      const parsed = peerParse(record);
      return parsed ? sessionDeliveryLabel(parsed) : origLabel.apply(this, arguments);
    };
  }
  const render = function sessionCardsRenderContextNoteHtml(record, i) {
    const parsed = peerParse(record);
    if (!parsed) return origRender.apply(this, arguments);
    const markerRecord = Object.assign({}, record, { text: CARD_BODY_MARKER });
    const shell = String(origRender.call(this, markerRecord, i));
    const markerAt = shell.search(new RegExp(`<p>${CARD_BODY_MARKER}</p>\\s*`));
    if (markerAt < 0) return origRender.apply(this, arguments);
    const markerLen = /^<p>[A-Z]+<\/p>\s*/.exec(shell.slice(markerAt))[0].length;
    const formatter = typeof mr.formatMsgText === 'function' ? (text) => mr.formatMsgText(text) : (text) => esc(text).replace(/\n/g, '<br>');
    const cards = renderSessionDeliveryHtml(parsed, { escHtml: esc, formatMsgText: formatter });
    let html = shell.slice(0, markerAt) + cards + shell.slice(markerAt + markerLen);
    const shownLabel = origLabel ? _text(origLabel.call(this, markerRecord)) : '';
    const labelSpan = `<span class="context-note-label">${esc(shownLabel)}</span>`;
    if (shownLabel && html.includes(labelSpan)) {
      html = html.replace(labelSpan, () => `<span class="context-note-label">${esc(sessionDeliveryLabel(parsed))}</span>`);
    }
    return html;
  };
  render.sessionMessageCards = true;
  mr.renderContextNoteHtml = render;
  return true;
}

if (typeof window !== 'undefined') {
  if (!installSessionMessageCards(window.MR) && typeof window.addEventListener === 'function') {
    // The phone shell loads /js/core before message-renderer; MR exists by DOMContentLoaded, which
    // also reaches window — listened for there, so module scope never reads the document.
    window.addEventListener('DOMContentLoaded', () => installSessionMessageCards(window.MR), { once: true });
  }
}

  // The public names only — helpers stay private to this section (grant-card.js has its own `_text`).
  const SessionMessageCards = Object.freeze({ parseSessionDelivery, renderSessionDeliveryHtml, sessionDeliveryLabel, sessionPeerKind, sessionPeerBodyHtml, sessionDeliveryPromptLabel, CTM_DELIVERY_HEADER_PATTERNS, installSessionMessageCards });
  if (typeof window !== 'undefined') Object.assign(window, SessionMessageCards);
  // Node: read by the tests as globalThis.SessionMessageCards (module.exports stays SessionUpdateRuns).
  if (typeof globalThis !== 'undefined') globalThis.SessionMessageCards = SessionMessageCards;
})();
