//@provides: _reviewScrollbackUrl, _reviewScrollbackPage, _reviewTerminalHistory
'use strict';

// The client half.
//
// A shell session has no agent transcript and never will, so its faithful history is the terminal
// output CTM already archives for 14 days. This file renders that archive in the Review pane as
// READ-ONLY PLAIN TEXT: the box's own GET /api/session/:id/scrollback pages (the only data source —
// no new route, no new auth row), ANSI stripped by the one shared helper
// (public/js/terminal-text-plain.js), newest page first with a "Load older" bar above it.
// No color, no ANSI->HTML, no xterm instance.
//
// Loaded by public/index.html as a classic <script> after js/core/recent-machine-source.js
// (recentRequestUrl/recentSourceForFilter) and js/net-reliability.js
// (reliableJsonFetch/renderPaneError), and after js/terminal-text-plain.js. Its tab-setup helpers
// (state/activateTab/savePref/renderReviewInfo/renderReviewActions/_renderReviewStatus) are reachable
// as the inline script's own globals, exactly as reviewSession reaches them.

// The page size when the box does not name one (server.js ARCHIVE_READ_MAX_ROWS is 2000).
const _REVIEW_SCROLLBACK_FALLBACK_ROWS = 2000;

/** The one ANSI stripper, resolved at CALL time so this file carries no load-order coupling. */
function _reviewTerminalPlainText(text) {
  const plain = typeof TerminalTextPlain !== 'undefined' ? TerminalTextPlain : null;
  return plain && typeof plain.stripAnsi === 'function' ? plain.stripAnsi(text) : String(text || '');
}

/**
 * The scrollback read's URL. The row's machine source is added exactly the way
 * _reviewMessagesUrl adds it (public/index.html: the hub proxy's `?machine=` + `&owner=self`, or
 * nothing at all for a hub/Local row, so a local URL keeps its current spelling byte for byte).
 * @param {string} sessionId
 * @param {{fromRow?: number, count?: number, metadataOnly?: boolean}} params
 * @returns {string}
 */
function _reviewScrollbackUrl(sessionId, params) {
  const opts = params || {};
  let url = `/api/session/${encodeURIComponent(sessionId)}/scrollback?token=${state.token}`;
  if (Number.isInteger(opts.fromRow)) url += `&fromRow=${opts.fromRow}`;
  if (Number.isInteger(opts.count)) url += `&count=${opts.count}`;
  if (opts.metadataOnly) url += '&metadataOnly=1';
  return url + recentRequestUrl('', recentSourceForFilter(state.reviewMachine));
}

/** A row index that is a usable number, else null (Number(null) is 0, which is NOT a row here). */
function _reviewScrollbackRow(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * The newest page's window over the archive, from a `metadataOnly=1` probe. The probe answers
 * `rows: []`, `firstRow/lastRow: null` and the real bounds under `archiveBounds`; the row-page
 * answer carries the same bounds flat. `firstShown` is the row index the page starts at — the row a
 * "Load older" fetch must end just before — and is null when there is nothing archived.
 * @param {object} meta
 * @returns {{fromRow: number, count: number, firstShown: number|null, archiveFirstRow: number|null}}
 */
function _reviewScrollbackPage(meta) {
  const bounds = (meta && meta.archiveBounds) || {};
  const count = Math.max(1, Number(meta && meta.maxRows) || _REVIEW_SCROLLBACK_FALLBACK_ROWS);
  const firstRow = _reviewScrollbackRow((meta && meta.firstRow) ?? bounds.firstRow);
  const lastRow = _reviewScrollbackRow((meta && meta.lastRow) ?? bounds.lastRow);
  if (firstRow === null || lastRow === null || lastRow < firstRow) {
    return { fromRow: 0, count, firstShown: null, archiveFirstRow: firstRow };
  }
  const fromRow = Math.max(firstRow, lastRow - count + 1);
  return { fromRow, count, firstShown: fromRow, archiveFirstRow: firstRow };
}

/** The rows of one page, oldest first, as the single plain-text block. */
function _reviewScrollbackText(rows) {
  return (Array.isArray(rows) ? rows : []).map(row => _reviewTerminalPlainText(row && row.a)).join('\n');
}

/** The pane's own empty status (`_renderReviewStatus`, else a plain line). */
function _reviewTerminalEmpty(container, onRetry) {
  const text = 'No terminal output recorded for this shell.';
  if (typeof _renderReviewStatus === 'function') {
    _renderReviewStatus(container, text, onRetry);
    return;
  }
  container.textContent = text;
}

/**
 * Open the Review tab on a shell session's terminal history.
 * Sets the tab up exactly as reviewSession does, then pages the box's scrollback archive.
 * @param {string} sessionId
 * @param {string} projectEntry
 * @param {string} title
 * @param {object} sessionData
 * @param {{background?: boolean}} [opts]
 */
async function _reviewTerminalHistory(sessionId, projectEntry, title, sessionData, opts) {
  const options = opts || {};
  if (!state.tabOrder.includes('review')) {
    state.tabOrder.push('review');
  }

  // Same stale-result guard as reviewSession: only the newest review may paint.
  const reviewRequestId = (state._reviewRequestCounter = (state._reviewRequestCounter || 0) + 1);
  state.reviewingSessionId = sessionId;
  state.reviewMachine = String(sessionData?.machine || '').trim();
  if (typeof _cancelReviewCatchUp === 'function') _cancelReviewCatchUp();

  savePref('reviewing_session', sessionId);
  if (!options.background) {
    history.replaceState(null, '', location.pathname + location.search + '#review=' + sessionId);
  }

  document.getElementById('review-title').textContent = title || sessionId.slice(0, 8);
  const container = document.getElementById('review-messages');
  container.textContent = '';
  delete container.dataset.turnMode;
  delete container.dataset.sessionId;
  container.dataset.reviewState = 'loading';

  try {
    if (sessionData) {
      document.getElementById('review-info').innerHTML = renderReviewInfo(sessionData); // escHtml output
      document.getElementById('review-actions').innerHTML = renderReviewActions(sessionData); // escHtml/escAttr output
    } else {
      document.getElementById('review-info').textContent = '';
      document.getElementById('review-actions').textContent = '';
    }
  } catch (infoErr) {
    console.error('[review] renderReviewInfo/Actions error:', infoErr.message, infoErr.stack);
    document.getElementById('review-info').textContent = '';
    document.getElementById('review-actions').textContent = '';
  }

  if (!options.background && typeof activateTab === 'function') {
    activateTab('review');
  }

  const retry = () => _reviewTerminalHistory(sessionId, projectEntry, title, sessionData, { background: true });
  const fail = (error) => {
    container.dataset.reviewState = 'error';
    renderPaneError(container, {
      title: 'Could not load terminal history',
      detail: (error && error.message) || 'The request failed.',
      onRetry: retry,
    });
  };

  let shownFirst = null;
  let archiveFirst = null;
  let pageCount = 0;
  let pre = null;
  let bar = null;

  try {
    const meta = await reliableJsonFetch(_reviewScrollbackUrl(sessionId, { metadataOnly: true }), { timeoutMs: 30000 });
    if (state._reviewRequestCounter !== reviewRequestId) return; // superseded
    if (meta?.error || meta?.ok === false) throw new Error(meta.error || 'scrollback_archive_unavailable');

    const windowSpec = _reviewScrollbackPage(meta);
    shownFirst = windowSpec.firstShown;
    archiveFirst = windowSpec.archiveFirstRow;
    pageCount = windowSpec.count;
    if (shownFirst === null) {
      container.dataset.reviewState = 'settled-empty';
      _reviewTerminalEmpty(container, retry);
      return;
    }

    const firstPage = await reliableJsonFetch(
      _reviewScrollbackUrl(sessionId, { fromRow: windowSpec.fromRow, count: windowSpec.count }),
      { timeoutMs: 30000 },
    );
    if (state._reviewRequestCounter !== reviewRequestId) return; // superseded
    if (firstPage?.error || firstPage?.ok === false) throw new Error(firstPage.error || 'scrollback_archive_unavailable');

    const rows = Array.isArray(firstPage.rows) ? firstPage.rows : [];
    if (!rows.length) {
      container.dataset.reviewState = 'settled-empty';
      _reviewTerminalEmpty(container, retry);
      return;
    }

    container.dataset.turnMode = 'review';
    container.dataset.sessionId = sessionId;
    container.dataset.reviewState = 'data';

    // "Load older" sits ABOVE the block, so the scroll position it prepends into stays anchored.
    bar = document.createElement('div');
    bar.className = 'review-terminal-history-bar';
    bar.style.cssText = 'padding:8px 12px 0;text-align:center;';
    pre = document.createElement('pre');
    pre.className = 'review-terminal-history';
    pre.style.cssText = 'margin:0;padding:12px 16px;white-space:pre-wrap;word-break:break-word;'
      + 'overflow-wrap:anywhere;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;';
    pre.textContent = _reviewScrollbackText(rows);
    container.appendChild(bar);
    container.appendChild(pre);
    // Newest last: open at the bottom, the way a terminal reads.
    container.scrollTop = container.scrollHeight;

    const paintOlderBar = () => {
      bar.textContent = '';
      if (shownFirst === null || archiveFirst === null || shownFirst <= archiveFirst) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn small review-terminal-history-older';
      button.textContent = 'Load older';
      button.addEventListener('click', loadOlder);
      bar.appendChild(button);
    };

    async function loadOlder() {
      if (shownFirst === null || archiveFirst === null) return;
      const fromRow = Math.max(archiveFirst, shownFirst - pageCount);
      const count = shownFirst - fromRow;
      if (count <= 0) return;
      const previousFirst = shownFirst;
      paintOlderBar(); // clears the bar; the button is rebuilt below once the fetch settles
      let olderPage;
      try {
        olderPage = await reliableJsonFetch(_reviewScrollbackUrl(sessionId, { fromRow, count }), { timeoutMs: 30000 });
      } catch (error) {
        if (state._reviewRequestCounter === reviewRequestId) fail(error);
        return;
      }
      if (state._reviewRequestCounter !== reviewRequestId) return; // superseded
      if (olderPage?.error || olderPage?.ok === false) {
        fail(new Error(olderPage.error || 'scrollback_archive_unavailable'));
        return;
      }
      const olderRows = (Array.isArray(olderPage.rows) ? olderPage.rows : [])
        .slice()
        .sort((a, b) => (Number(a?.r) || 0) - (Number(b?.r) || 0));
      const oldest = olderRows.length ? _reviewScrollbackRow(olderRows[0].r) : null;
      if (oldest !== null && oldest < previousFirst) {
        const previousTop = container.scrollTop;
        const previousHeight = container.scrollHeight;
        pre.textContent = _reviewScrollbackText(olderRows) + '\n' + pre.textContent;
        shownFirst = oldest;
        // Keep the reader's place: the block above grew by exactly the prepended height.
        container.scrollTop = previousTop + (container.scrollHeight - previousHeight);
      } else {
        // The box returned nothing older (a gap, or the archive's first row): stop offering it.
        shownFirst = archiveFirst;
      }
      paintOlderBar();
    }

    paintOlderBar();
  } catch (error) {
    if (state._reviewRequestCounter !== reviewRequestId) return; // superseded
    console.error('[review] terminal history error:', error.message, error.stack);
    fail(error);
  }
}
