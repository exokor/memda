'use strict';
// Cards the Conversation tab and the Review page share through MR (message-renderer.js installs
// them): the overflow "Load full content" loader and the v4 `notice` entry card. One
// implementation each, so Review and Conversation cannot drift.
(function (root) {
  // A row the server left as a pointer (`contentOverflow`) carries a "Load full content" button. It
  // fetches the full text and hands it to the owner's `hydrate(text, record, el)` (the Conv tab
  // hydrates its timeline store; Review re-mints the card from its resident record). The DOM is never
  // patched here. A failed load turns the button into "Retry full content".
  function attachOverflowLoader(el, record, options) {
    options = options || {};
    const pointer = record && record.contentOverflow;
    if (!el || typeof document === 'undefined' || !pointer || !pointer.sessionId
        || !Number.isSafeInteger(Number(pointer.messageIndex))) return el;
    const host = (el.querySelector && el.querySelector('.msg-text')) || el;
    if (!host || (host.querySelector && host.querySelector('.conversation-overflow-load'))) return el;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'conversation-overflow-load';
    button.textContent = 'Load full content';
    const ownerOptions = typeof options.forRecord === 'function' ? options.forRecord(record, el) : options;
    const isCurrent = () => typeof ownerOptions?.isCurrent !== 'function' || ownerOptions.isCurrent(record, el) === true;
    button.addEventListener('click', async () => {
      if (button.disabled || !isCurrent()) return;
      button.disabled = true;
      button.textContent = 'Loading full content...';
      try {
        if (typeof ownerOptions?.verifyCurrent === 'function' && await ownerOptions.verifyCurrent(record, el) !== true) return;
        if (!isCurrent()) return;
        const params = new URLSearchParams({ id: String(pointer.sessionId), index: String(pointer.messageIndex) });
        const response = await fetch('/api/session/message-content?' + params, { cache: 'no-store' });
        if (!isCurrent()) return;
        if (typeof ownerOptions?.verifyCurrent === 'function' && await ownerOptions.verifyCurrent(record, el) !== true) return;
        if (!isCurrent()) return;
        let payload = null;
        try { payload = await response.json(); } catch (parseError) { /* expected: a non-JSON error body carries no payload; the HTTP status is reported */ }
        if (!isCurrent()) return;
        if (typeof ownerOptions?.verifyCurrent === 'function' && await ownerOptions.verifyCurrent(record, el) !== true) return;
        if (!isCurrent()) return;
        if (!response.ok || !payload || !payload.message) throw new Error((payload && payload.error) || 'HTTP ' + response.status);
        const text = payload.message.text != null ? payload.message.text : (payload.message.content != null ? payload.message.content : '');
        const hydrated = typeof ownerOptions?.hydrate === 'function' ? ownerOptions.hydrate(String(text), record, el) : false;
        if (!hydrated) throw new Error('Full message is no longer resident');
      } catch (error) {
        if (!isCurrent()) return;
        button.disabled = false;
        button.textContent = 'Retry full content';
        button.title = (error && error.message) || 'Full content is unavailable';
      }
    });
    host.appendChild(button);
    return el;
  }

  const NOTICE_STATUS_LABEL = { failed: 'Failed', error: 'Failed', stopped: 'Stopped', aborted: 'Stopped', blocked: 'Blocked' };

  // A v4 `notice` Entry (lib/conversation-page-v4.js): the terminal notice of a failed, stopped or
  // blocked Memda turn. It reuses the Memda error card styling and has no disclosure: the text IS
  // the card.
  function renderNoticeHtml(record, i) {
    const m = record || {};
    const time = m.timestamp ? new Date(m.timestamp).toLocaleString() : '';
    const status = String(m.status || '').toLowerCase();
    const label = NOTICE_STATUS_LABEL[status] || 'Notice';
    return '<div class="review-msg system memda-error-msg key-msg conversation-notice"'
      + (status ? ' data-notice-status="' + escHtml(status) + '"' : '') + '>'
      + '<div class="msg-header">'
      + '<span class="msg-role">' + escHtml('Memda ' + label) + '</span>'
      + '<span class="msg-time">' + escHtml(time) + '</span>'
      + '</div>'
      + '<div class="msg-text" data-msg-idx="' + escHtml(String(i)) + '">'
      + '<div class="memda-error-body">' + escHtml(String(m.text == null ? '' : m.text)) + '</div>'
      + '</div></div>';
  }

  // "Show N more entries": the server elided the largest turn's middle (all answers but the last, all
  // reasoning). The row asks whoever owns the timeline to fetch them (`entries=`).
  function elidedRow(turn) {
    const count = Number(turn.elided.count) || 0;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'conversation-elided-row';
    row.dataset.turnId = String(turn.turnId);
    row.dataset.entriesCursor = String(turn.elided.entriesCursor || '');
    row.textContent = 'Show ' + count + ' more ' + (count === 1 ? 'entry' : 'entries');
    row.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (row.disabled) return;
      row.disabled = true;
      row.textContent = 'Loading ' + count + ' ' + (count === 1 ? 'entry' : 'entries') + '…';
      if (typeof CustomEvent === 'function') {
        row.dispatchEvent(new CustomEvent('conversation-elided-expand', {
          bubbles: true, detail: { turnId: turn.turnId, entriesCursor: turn.elided.entriesCursor, row },
        }));
      }
    });
    return row;
  }

  function formatTurnDuration(ms) {
    const total = Math.round(Number(ms) / 1000);
    if (!Number.isFinite(total) || total < 1) return '';
    if (total < 60) return total + 's';
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return minutes + 'm' + (total % 60 ? ' ' + (total % 60) + 's' : '');
    const hours = Math.floor(minutes / 60);
    return hours + 'h' + (minutes % 60 ? ' ' + (minutes % 60) + 'm' : '');
  }

  function install(MR) {
    MR.elidedRow = elidedRow;
    MR.formatTurnDuration = formatTurnDuration;
    MR.attachOverflowLoader = attachOverflowLoader;
    MR.renderNoticeHtml = renderNoticeHtml;
    // The prompt card and every entry card of a minted turn node, zipped by `data-turn-entry` (a
    // renderer that returned null for one entry leaves no node, so children are NOT positional).
    MR.attachTurnOverflowLoaders = function (node, turn, options) {
      if (!node || !turn) return node;
      if (turn.prompt) attachOverflowLoader((node.querySelector && node.querySelector('.prompt-turn-prompt')) || node, turn.prompt, options);
      const body = typeof MR.getPromptTurnBody === 'function' ? MR.getPromptTurnBody(node) : null;
      const entries = Array.isArray(turn._order) ? turn._order : [];
      for (const child of Array.from((body && body.children) || [])) {
        const entry = entries[Number(child.dataset && child.dataset.turnEntry)];
        if (entry) attachOverflowLoader(child, entry.record, options);
      }
      return node;
    };
  }

  const api = { attachOverflowLoader, renderNoticeHtml, install };
  if (root) root.CTMConversationTurnCards = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
