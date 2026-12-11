'use strict';
// Memda Slack conversation cards.
//
// A Slack turn reaches the conversation as two durable display parts on the same
// chat row (`slack_inbound` / `slack_draft`, JSON strings written by
// packages/agent/slack/inbound/draft.js). What the owner reads is the CARD, not the
// model-visible draft prompt the row's content carries — so the whole of
// that rendering lives here, in one module with one escaping rule:
//
//   * every field is escaped text (the inbound body is untrusted third-party
//     content: it never becomes markup, anti-goal "no CSS hiding");
//   * a permalink only becomes an href when it is https: (a javascript:/data:
//     scheme must never reach the DOM);
//   * draft status strings are the closed set the door defines.
//
// UMD wrapper mirrors public/js/memda/shell.js: browser global
// (`window.MemdaSlackCards`) and Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaSlackCards = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  var MemdaCore = (typeof window !== 'undefined' && window.MemdaCore) || {};
  // The fallback must still escape: an identity fallback would render raw HTML if
  // memda-core.js ever failed to load before this module.
  var esc = MemdaCore.esc || function(s) {
    return s == null ? '' : String(s).replace(/[&<>"']/g, function(c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };

  function partType(part) {
    if (!part || typeof part !== 'object') return '';
    return String(part.part_type || part.type || '');
  }

  // A part's `content` is a JSON string; a malformed one is a report, never a
  // throw out of the whole history render (the row falls back to its plain bubble).
  function parseContent(part, type) {
    var raw = part && part.content;
    if (typeof raw !== 'string' || raw === '') return null;
    var parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      console.warn('[memda-slack] ignoring malformed ' + type + ' part:',
        error && error.message ? error.message : error);
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  }

  // The row's display parts → {inbound, draft} (either may be null), or
  // null when the row carries neither — that null is what keeps an ordinary turn
  // rendering exactly as it did before.
  function fromParts(parts) {
    if (!Array.isArray(parts) || parts.length === 0) return null;
    var inbound = null;
    var draft = null;
    parts.forEach(function(part) {
      var type = partType(part);
      if (type !== 'slack_inbound' && type !== 'slack_draft') return;
      var parsed = parseContent(part, type);
      if (!parsed) return;
      if (type === 'slack_inbound') inbound = inbound || parsed;
      else draft = draft || parsed;
    });
    if (!inbound && !draft) return null;
    return { inbound: inbound, draft: draft };
  }

  function relativeTimeText(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n <= 0) return '';
    var diff = Date.now() - n;
    var minutes = Math.floor(Math.abs(diff) / 60000);
    if (minutes < 1) return 'just now';
    var text = minutes < 60
      ? minutes + 'm'
      : (minutes < 1440 ? Math.floor(minutes / 60) + 'h' : Math.floor(minutes / 1440) + 'd');
    return diff >= 0 ? text + ' ago' : 'in ' + text;
  }

  // Slack timestamps are epoch SECONDS ("1730000000.000100"); the row's own
  // created_at is the fallback when a part carries no ts.
  function inboundTimeText(inbound, createdAt) {
    var ts = Number(inbound && inbound.ts);
    if (isFinite(ts) && ts > 0) return relativeTimeText(ts * 1000);
    var created = createdAt ? Date.parse(createdAt) : NaN;
    return Number.isFinite(created) ? relativeTimeText(created) : '';
  }

  // The sender's display name, the id when the name is missing, never blank.
  function inboundSender(inbound) {
    var name = inbound && inbound.sender_name != null ? String(inbound.sender_name).trim() : '';
    if (name) return name;
    var id = inbound && inbound.sender_id != null ? String(inbound.sender_id).trim() : '';
    return id || 'Unknown';
  }

  // "Slack DM" for a DM lane, "#channel" for a mention/thread lane.
  function inboundSource(inbound) {
    if (String((inbound && inbound.lane) || '') === 'dms') return 'Slack DM';
    var name = inbound && inbound.channel_name != null ? String(inbound.channel_name).trim() : '';
    var id = inbound && inbound.channel_id != null ? String(inbound.channel_id).trim() : '';
    var channel = name || id;
    return channel ? '#' + channel : 'Slack';
  }

  // The inbound card — header (sender · source · when), body, and a permalink
  // only when it is https:.
  function renderInboundCard(inbound, createdAt) {
    var when = inboundTimeText(inbound, createdAt);
    var html = '<div class="md-slack-inbound-card">';
    html += '<div class="md-slack-inbound-head">'
      + '<span class="md-slack-inbound-sender">' + esc(inboundSender(inbound)) + '</span>'
      + '<span class="md-slack-inbound-source"> · ' + esc(inboundSource(inbound)) + '</span>';
    if (when) html += '<span class="md-slack-inbound-time">' + esc(when) + '</span>';
    html += '</div>';
    html += '<div class="md-slack-inbound-text">' + esc((inbound && inbound.text) || '') + '</div>';
    var permalink = String((inbound && inbound.permalink) || '');
    if (/^https:\/\//i.test(permalink)) {
      html += '<a class="md-slack-inbound-link" href="' + esc(permalink) + '" target="_blank" rel="noopener noreferrer">Open in Slack</a>';
    }
    html += '</div>';
    return html;
  }

  // The door's closed set, plus its own "nothing to send" case (`none`).
  var DRAFT_STATUS_TEXT = {
    drafting: 'Drafting…',
    awaiting_approval: 'Draft awaiting your approval · Review in Inbox',
    sent: 'Sent to Slack',
    denied: 'Not sent (policy denies slack.reply)',
    none: 'No reply needed',
  };

  function draftStatusText(draft) {
    if (!draft || typeof draft !== 'object') return '';
    var status = String(draft.status || '');
    if (status === 'failed') {
      var reason = draft.error != null && String(draft.error).trim() ? String(draft.error) : 'unknown error';
      return 'Draft failed: ' + reason;
    }
    return DRAFT_STATUS_TEXT[status] || '';
  }

  // The status strip under the reply the draft produced. `bind` is the surface's
  // own per-load binding emitter (`weCall` in chat-conversation.js); without it
  // the awaiting-approval button still reads, but binds nothing.
  function renderDraftStrip(draft, bind) {
    var text = draftStatusText(draft);
    if (!text) return '';
    var status = String((draft && draft.status) || '');
    if (status === 'awaiting_approval') {
      // The approval card lives in the Inbox view: this is a link to it, never a
      // second approval UI.
      var binding = typeof bind === 'function' ? bind('_navToInbox') : '';
      return '<div class="md-slack-draft-strip awaiting_approval">'
        + '<button type="button" class="md-slack-draft-review"' + binding + '>' + esc(text) + '</button>'
        + '</div>';
    }
    return '<div class="md-slack-draft-strip ' + esc(status) + '">'
      + '<span class="md-slack-draft-status">' + esc(text) + '</span></div>';
  }

  // The assistant row of a Slack turn is a draft for the owner to review, not the
  // owner's own assistant turn.
  function assistantLabel(hasSlack) {
    return hasSlack ? 'Draft reply' : 'MEMDA';
  }

  return {
    fromParts: fromParts,
    renderInboundCard: renderInboundCard,
    renderDraftStrip: renderDraftStrip,
    assistantLabel: assistantLabel,
  };
});
