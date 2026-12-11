'use strict';

// Shared contract-v4 mock for the Conversation Playwright specs (conversation-view turn-addressed
// history). Two ways in, one builder:
//
//   Node side   buildConversationV4Page(messages, opts)  -> the v4 envelope body (page.route bodies)
//   Page side   installConversationV4Mock(page) defines window.__v4 = { page, response }
//               where __v4.page is the SAME function and __v4.response(body, init) wraps a body in a
//               fetch Response (window.fetch overrides inside page.evaluate).
//
// `messages` is the flat [{role:'user'|'assistant', text, id?|parentUuid?, timestamp?, model?}] list the pre-v4
// specs used: every user message opens a whole turn (prompt), consecutive assistant messages fold
// into ONE answer entry (the server's fold), assistant messages before the first user message
// are dropped. The envelope shape is lib/conversation-page-v4.js.
// `opts.status: 'syncing'` is the import-behind verdict (the client's catch-up ladder trigger).

// Self-contained on purpose: its source text is injected into the page.
function buildConversationV4Page(messages, opts) {
  opts = opts || {};
  const pad = (n) => String(n).padStart(6, '0');
  const at = (m, fallback) => {
    const t = m && m.timestamp ? Date.parse(m.timestamp) : NaN;
    return Number.isFinite(t) ? t : fallback;
  };
  const generation = String(opts.generation || '2');
  const turns = [];
  let seq = 0;
  for (const m of messages || []) {
    seq += 1;
    const key = pad(seq);
    const id = String(m.id || m.parentUuid || ('mock-' + seq));
    const when = at(m, 1765000000000 + seq * 1000);
    if (m.role === 'user') {
      turns.push({
        turnId: 'turn-' + id, kind: 'human', firstPositionKey: key,
        startedAtMs: when, endedAtMs: when, rowCount: 1, byteCount: String(m.text || '').length,
        prompt: { stableKey: id, text: String(m.text || ''), createdAtMs: when, provenance: 'human' },
        entries: [],
      });
      continue;
    }
    const turn = turns[turns.length - 1];
    if (!turn) continue;
    const last = turn.entries[turn.entries.length - 1];
    turn.rowCount += 1;
    turn.endedAtMs = when;
    if (last && last.kind === 'answer') {
      last.text += '\n\n' + String(m.text || '');
      last.stableKeys.push(id);
    } else {
      turn.entries.push({
        kind: 'answer', stableKeys: [id], text: String(m.text || ''), createdAtMs: when,
        final: true, hiddenReasoningCount: 0, ...(m.model ? { model: m.model } : {}),
      });
    }
  }
  const records = turns.map((turn, i) => ({
    ...turn, ordinal: (opts.firstOrdinal || 0) + i,
    cursor: turn.firstPositionKey + '|' + turn.turnId + '|' + generation,
  }));
  const body = {
    contractVersion: 4,
    status: opts.status || 'ready',
    generation,
    turns: records,
    hasOlder: opts.hasOlder === true,
    hasNewer: false,
    turnCount: records.length + (opts.olderTurns || 0),
    rowHwm: { maxRowId: opts.maxRowId != null ? opts.maxRowId : (messages || []).length, indexSpace: 'global-item-id' },
  };
  if (body.hasOlder) body.olderCursor = opts.olderCursor || records[0].cursor;
  return body;
}

const V4_MOCK_SOURCE = `(() => {
  const page = ${buildConversationV4Page.toString()};
  function response(body, init) {
    return new Response(JSON.stringify(body), {
      status: (init && init.status) || 200,
      headers: { 'Content-Type': 'application/json', ...((init && init.headers) || {}) },
    });
  }
  window.__v4 = { page, response };
})();`;

async function installConversationV4Mock(page) {
  await page.evaluate(V4_MOCK_SOURCE);
}

module.exports = { buildConversationV4Page, installConversationV4Mock, V4_MOCK_SOURCE };
