'use strict';

// The conversation lives in session_message_rows. SessionStream must not synchronously materialize the
// entire row store on the main loop; warm summaries hydrate through a bounded async page cache.
// Pure mocks: no DB, no live state.

const test = require('node:test');
const assert = require('node:assert/strict');
const { SessionStream } = require('../lib/session-stream');

function makeStream(opts = {}) {
  const dbModule = opts.dbModule || opts;
  return new SessionStream({ dbModule, summaryPageLoader: opts.summaryPageLoader });
}

function expectedTurns(rows = ROWS) {
  return rows.map((m) => ({
    role: m.role,
    kind: m.kind, // Summary turns carry kind/provenance so the prompt lane can drop machine rows
    provenance: m.provenance,
    text: m.text,
    timestamp: m.timestamp,
  }));
}

const ROWS = [
  { role: 'user', text: 'reconstructed from rows', timestamp: 1 },
  { role: 'assistant', text: 'answer from rows', timestamp: 2 },
];

test('_dbMessagesForRow does not full-read rows for a metadata row', () => {
  const stream = makeStream({
    getSessionMessagesArray: () => { throw new Error('full read forbidden'); },
  });
  // A meta row (getSessionRowMetadata): messages_len present, no `messages` column.
  const row = { ctm_session_id: 's1', messages_len: 2 };
  assert.equal(stream._dbMessagesForRow(row), null, 'metadata rows stay lazy');
});

test('_dbTurnsForSummary hydrates metadata through the bounded async page cache', async () => {
  let pageRequest = null;
  const stream = makeStream({
    dbModule: {},
    summaryPageLoader: async (id, opts) => {
      pageRequest = { id, opts };
      return { messages: ROWS, total: ROWS.length };
    },
  });
  const row = { ctm_session_id: 's1', messages_len: ROWS.length };
  assert.deepEqual(stream._dbTurnsForSummary('s1', 2, row), [], 'first sync pass schedules only');
  await stream._awaitDbSummaryPage('s1');
  assert.equal(pageRequest.id, 's1');
  assert.ok(pageRequest.opts.limit >= 2, 'bounded page loader receives a scan limit');
  assert.deepEqual(stream._dbTurnsForSummary('s1', 2, row), expectedTurns());
});

test('_dbTurnsForSummary hydrates when a full row carries an empty message projection', async () => {
  const stream = makeStream({
    dbModule: {},
    summaryPageLoader: async () => ({ messages: ROWS, total: ROWS.length }),
  });
  const row = { ctm_session_id: 's2', messages: '[]', messages_len: ROWS.length };
  assert.deepEqual(stream._dbTurnsForSummary('s2', 2, row), []);
  await stream._awaitDbSummaryPage('s2');
  assert.deepEqual(stream._dbTurnsForSummary('s2', 2, row), expectedTurns());
});

test('_dbTurnsForSummary replaces a reconstructed message projection with bounded rows', async () => {
  const projected = JSON.stringify([{ role: 'user', text: 'projected row content' }]);
  const stream = makeStream({
    dbModule: {},
    summaryPageLoader: async () => ({ messages: ROWS, total: ROWS.length }),
  });
  const row = { ctm_session_id: 's-real', messages: projected, messages_len: 1 };
  assert.deepEqual(
    stream._dbTurnsForSummary('s-real', 2, row),
    [{ role: 'user', kind: undefined, provenance: undefined, text: 'projected row content', timestamp: 0 }],
    'the reconstructed projection remains available while the row page is pending'
  );
  await stream._awaitDbSummaryPage('s-real');
  assert.deepEqual(stream._dbTurnsForSummary('s-real', 2, row), expectedTurns(), 'rows are the read truth');
});

test('_dbMessagesForRow stays empty when rows are empty', () => {
  const stream = makeStream({
    getSessionMessagesArray: () => [], // nothing in rows either
  });
  const row = { ctm_session_id: 's3', messages_len: 2 };
  assert.equal(stream._dbMessagesForRow(row), null, 'no row content stays empty without throwing');
});
