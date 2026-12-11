'use strict';

// R3-4: getSmartRoutingSummaryRefreshInput ran a COUNT+MAX fingerprint query AND a 24-row
// ORDER BY DESC fetch UNCONDITIONALLY, per turn-close and per routing-panel poll. This suite
// verifies:
//  1. db.js: the new _getSmartRoutingSummaryFingerprint uses published row stats plus a 1-row
//     query (never the COUNT+MAX or 24-row `LIMIT ?` fetch), and its fingerprint matches
//     getSmartRoutingSummaryRefreshInput's fingerprint for the same session (safe drop-in for
//     the comparison).
//  2. server.js: _refreshSmartRoutingSummary short-circuits on an unchanged fingerprint WITHOUT
//     calling dbModule.getSmartRoutingSummaryRefreshInput at all.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

const m = (role, content, t) => ({ role, content, timestamp: t });

function commitV2Fixture(db, sessionId, messages) {
  const sourceId = `test:smart-routing:${sessionId}`;
  db.commitConversationBatchV2({
    items: messagesToDurableItems(messages.map((message, index) => ({
      ...message,
      uuid: `${sessionId}:${index}`,
    })), {
      provider: 'claude',
      canonicalSessionId: sessionId,
      sourceId,
    }),
    cursor: {
      sourceId,
      provider: 'claude',
      sourceFingerprint: `fixture:${messages.length}`,
      byteOffset: messages.length,
      sourceSize: messages.length,
      parserVersion: 1,
    },
  });
  db.seedRowCursorRegistry({ sourceIds: [sessionId], statFiles: false });
}

test('db.js: _getSmartRoutingSummaryFingerprint uses row stats and never runs aggregate or page queries', () => {
  const dbSource = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'db.js')));
  const statsStart = dbSource.indexOf('function _sessionMessageRowStats(');
  const start = dbSource.indexOf('function _getSmartRoutingSummaryFingerprint(');
  assert.notEqual(statsStart, -1);
  assert.notEqual(start, -1);
  const end = dbSource.indexOf('\nfunction getSmartRoutingSummaryRefreshInput(', start);
  assert.notEqual(end, -1);
  const statsSource = dbSource.slice(statsStart, start);
  const fnSource = dbSource.slice(start, end);
  assert.match(statsSource, /_rowCursorRegistryFullySeeded/);
  assert.match(statsSource, /rowCursorRegistry\.get\(id\)/);
  assert.match(fnSource, /_sessionMessageRowStats\(d, id\)/);
  assert.doesNotMatch(fnSource, /COUNT\(\*\)|MAX\(message_index\)/);
  assert.doesNotMatch(fnSource, /LIMIT\s*\?/, 'fingerprint must not issue the parameterized 24-row fetch');
  assert.match(fnSource, /LIMIT 1/, 'fingerprint reads only a single last-row probe');
});

test('db.js: _getSmartRoutingSummaryFingerprint matches getSmartRoutingSummaryRefreshInput.fingerprint for the same state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sr-fingerprint-'));
  let db = null;
  try {
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    const sid = 'sr-1';
    commitV2Fixture(db, sid, [
      m('user', 'first prompt', '2026-07-10T10:00:00Z'),
      m('assistant', 'first answer', '2026-07-10T10:00:01Z'),
      m('user', 'second prompt', '2026-07-10T10:01:00Z'),
    ]);
    db.markRowCursorRegistryFullySeeded();

    const fp = db._getSmartRoutingSummaryFingerprint(sid);
    const full = db.getSmartRoutingSummaryRefreshInput(sid, { limit: 24 });
    assert.equal(fp.fingerprint, full.fingerprint, 'cheap fingerprint must equal the full-input fingerprint for the same state');
    assert.equal(fp.messageCount, full.messageCount);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    delete process.env.CTM_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('db.js: fingerprint changes when a new row is appended', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sr-fingerprint-2-'));
  let db = null;
  try {
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    const sid = 'sr-2';
    commitV2Fixture(db, sid, [m('user', 'hi', '2026-07-10T10:00:00Z')]);
    db.markRowCursorRegistryFullySeeded();
    const fp1 = db._getSmartRoutingSummaryFingerprint(sid);
    commitV2Fixture(db, sid, [m('user', 'hi', '2026-07-10T10:00:00Z'), m('assistant', 'hello', '2026-07-10T10:00:01Z')]);
    const fp2 = db._getSmartRoutingSummaryFingerprint(sid);
    assert.notEqual(fp1.fingerprint, fp2.fingerprint);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    delete process.env.CTM_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


function correctV2Fixture(db, sessionId, message) {
  const sourceId = `test:smart-routing:${sessionId}`;
  db.commitConversationBatchV2({
    items: messagesToDurableItems([{ ...message, uuid: `${sessionId}:0` }], {
      provider: 'claude',
      canonicalSessionId: sessionId,
      sourceId,
    }),
    cursor: {
      sourceId,
      provider: 'claude',
      sourceFingerprint: 'fixture:corrected',
      byteOffset: 1,
      sourceSize: 1,
      parserVersion: 1,
    },
  });
  db.seedRowCursorRegistry({ sourceIds: [sessionId], statFiles: false });
}

test('db.js: fingerprint changes when v2 corrects text at the same stable key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sr-fingerprint-correction-'));
  let db = null;
  try {
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    const sid = 'sr-correction';
    commitV2Fixture(db, sid, [m('assistant', 'draft answer', '2026-07-10T10:00:00Z')]);
    db.markRowCursorRegistryFullySeeded();
    const before = db._getSmartRoutingSummaryFingerprint(sid);

    correctV2Fixture(db, sid, m('assistant', 'corrected answer', '2026-07-10T10:00:00Z'));

    const after = db._getSmartRoutingSummaryFingerprint(sid);
    const full = db.getSmartRoutingSummaryRefreshInput(sid, { limit: 24 });
    assert.notEqual(after.fingerprint, before.fingerprint);
    assert.equal(after.fingerprint, full.fingerprint);
    assert.equal(full.messages[0].text, 'corrected answer');
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    delete process.env.CTM_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server.js: _refreshSmartRoutingSummary skips the 24-row fetch entirely when the fingerprint is unchanged', async () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSource.indexOf('async function _refreshSmartRoutingSummary(');
  assert.notEqual(start, -1);
  // Bounded extraction: up to the next top-level function declaration.
  const end = serverSource.indexOf('\nfunction _smartRoutingCachedSummariesFor(', start);
  assert.notEqual(end, -1);
  const source = serverSource.slice(start, end);

  let refreshInputCalls = 0;
  const dbModule = {
    getSmartRoutingSummary: () => ({ inputFingerprint: '5:abc', summary: 'cached summary' }),
    _getSmartRoutingSummaryFingerprint: () => ({ fingerprint: '5:abc', messageCount: 5, lastMessageAt: '' }),
    getSmartRoutingSummaryRefreshInput: () => { refreshInputCalls += 1; return { messages: [], fingerprint: '5:abc', messageCount: 5 }; },
  };
  const sandbox = {
    dbModule,
    smartRoutingSummary: {},
    _activeSessionTitlePayload: () => ({}),
    _upsertSmartRoutingSummaryWithRetry: async () => null,
    recordSessionDiagnostic: () => {},
    console,
    Promise,
    Array,
    Date,
  };
  vm.runInNewContext(`${source}\nthis.refresh = _refreshSmartRoutingSummary;`, sandbox);

  const result = await sandbox.refresh('sr-3', {}, 'claude', 'test');

  assert.equal(refreshInputCalls, 0, 'unchanged fingerprint must short-circuit before the 24-row fetch');
  assert.equal(result.summary, 'cached summary');
});

test('server.js: _refreshSmartRoutingSummary DOES call the 24-row fetch when the fingerprint changed', async () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSource.indexOf('async function _refreshSmartRoutingSummary(');
  const end = serverSource.indexOf('\nfunction _smartRoutingCachedSummariesFor(', start);
  const source = serverSource.slice(start, end);

  let refreshInputCalls = 0;
  const dbModule = {
    getSmartRoutingSummary: () => ({ inputFingerprint: '5:abc', summary: 'stale summary' }),
    _getSmartRoutingSummaryFingerprint: () => ({ fingerprint: '6:def', messageCount: 6, lastMessageAt: '' }),
    getSmartRoutingSummaryRefreshInput: () => {
      refreshInputCalls += 1;
      return { messages: [{ role: 'user', text: 'hi' }], fingerprint: '6:def', messageCount: 6, lastMessageAt: '' };
    },
  };
  const sandbox = {
    dbModule,
    smartRoutingSummary: {
      deriveSmartRoutingSummaryFromMessages: () => ({ summary: 'new summary', latestPrompt: '', latestOutcome: '', routingText: '', source: 'derived' }),
      truncateText: (s) => s,
    },
    _activeSessionTitlePayload: () => ({}),
    _upsertSmartRoutingSummaryWithRetry: async (row) => row,
    recordSessionDiagnostic: () => {},
    console,
    Promise,
    Array,
    Date,
  };
  vm.runInNewContext(`${source}\nthis.refresh = _refreshSmartRoutingSummary;`, sandbox);

  const result = await sandbox.refresh('sr-4', {}, 'claude', 'test');

  assert.equal(refreshInputCalls, 1, 'a changed fingerprint must still fetch the full input exactly once');
  assert.equal(result.summary, 'new summary');
});
