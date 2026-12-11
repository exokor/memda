'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const rowCursors = require('../lib/row-cursor-registry');
const { importConversationFixture, replaceConversationFixture } = require('../tests/helpers/conversation-row-fixture');

// _computePromptMessagesFromFreshestSource moved VERBATIM to
// lib/api/session-messages.js. Read server.js plus that module (deps prefix stripped, requires
// rebased) as one text so a sliced function can be found wherever it now lives.
function readServerPlusSessionMessages() {
  return require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n'
    + require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js')))
      .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/");
}

function freshDb(dir) {
  const dbPath = require.resolve('../db');
  delete require.cache[dbPath];
  process.env.CTM_DATA_DIR = dir;
  return require('../db');
}

function conversation(sessionId, messages) {
  return {
    session_id: sessionId,
    project_path: '/tmp/row-cursor-registry',
    messages,
    user_msg_count: messages.filter((message) => message.role === 'user').length,
    assistant_msg_count: messages.filter((message) => message.role === 'assistant').length,
    title: 'Row cursor fixture',
    first_message: messages[0]?.text || '',
    file_size: 0,
    model_provider: 'anthropic',
    import_parser_version: 1,
  };
}

function workerCommitPayload(sessionId, rows) {
  return {
    action: 'commitConversationDelta',
    args: [{
      sourceId: `row-cursor-test:${sessionId}`,
      provider: 'memda',
      adapterKind: 'structured-projection',
      canonicalSessionId: sessionId,
      logicalSessionKey: sessionId,
      lineageGroup: `row-cursor-test:${sessionId}`,
      baseSourceVersion: 0,
      generation: 1,
      parserVersion: 1,
      observedHwm: { messageCount: rows.length },
      committedHwm: { messageCount: rows.length },
      snapshotComplete: false,
      mutations: rows.map((row, index) => ({
        op: 'upsert',
        sourceEventKey: `event:${index}`,
        semanticMessageKey: `message:${index}`,
        role: row.role,
        text: row.text,
        timestamp: row.timestamp,
      })),
      reason: 'row-cursor-worker-test',
    }],
  };
}

const messages = [
  { role: 'user', text: 'first prompt', timestamp: '2026-07-09T10:00:00.000Z' },
  { role: 'assistant', text: 'first answer', timestamp: '2026-07-09T10:00:01.000Z' },
];

test('full-corpus cursor snapshots require an explicit boot-only allowance', () => {
  const sqlite = {
    prepare() {
      throw new Error('an unscoped snapshot must fail before issuing SQL');
    },
  };
  assert.throws(
    () => rowCursors.loadSnapshots(sqlite),
    (error) => error?.code === 'CTM_ROW_CURSOR_UNSCOPED_SCAN_FORBIDDEN',
  );
});

function insertTranscriptFile(db, { sessionId, file, size, offset = size }) {
  db.getDb().prepare(`
    INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, size, mtime_ms,
       offset, partial_line, parser_version, status, last_error, updated_at)
    VALUES (?, ?, ?, 'claude', ?, ?, ?, '', 1, 'ok', '', datetime('now'))
  `).run(file, sessionId, sessionId, size, Date.now(), offset);
}
test('a registry miss never runs the cold oracle on the caller thread', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-cursor-miss-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  try {
    rowCursors.clear();
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    importConversationFixture(db, conversation('cold-once', messages));
    rowCursors.clear();

    const sqlite = db.getDb();
    const originalPrepare = sqlite.prepare;
    let prepareCalls = 0;
    sqlite.prepare = function prepareSpy() {
      prepareCalls += 1;
      return originalPrepare.apply(this, arguments);
    };
    try {
      const first = db.getSessionRowSourceCursorState('cold-once');
      const second = db.getSessionRowSourceCursorState('cold-once');
      assert.equal(first.fresh, false);
      assert.equal(first.checked, false);
      assert.equal(first.state, 'registry_pending');
      assert.equal(first.rowCount, 0);
      assert.deepEqual(second, first);
      assert.equal(prepareCalls, 0, 'a hot-path registry miss must not prepare SQL');
      assert.equal(rowCursors.get('cold-once'), null);
    } finally {
      sqlite.prepare = originalPrepare;
    }
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('direct transcript ingest republishes file cursor growth', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-cursor-direct-ingest-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousV2Ingest = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  let db;
  try {
    // v23: a running CTM always ingests into the v2 store; the test harness opts in.
    process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
    rowCursors.clear();
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    const file = path.join(dir, 'direct-agent.jsonl');
    const line = (value) => `${JSON.stringify(value)}\n`;
    fs.writeFileSync(file, line({ type: 'user', timestamp: '2026-07-09T12:00:00Z', message: { role: 'user', content: 'one' } }));
    const { ingestJsonlFile } = require('../lib/transcript-store');

    ingestJsonlFile(db.getDb(), {
      filePath: file,
      agentSessionId: 'direct-agent',
      ctmSessionId: 'direct-agent',
      provider: 'claude',
    });
    const first = rowCursors.get('direct-agent');
    assert.ok(first);
    assert.equal(first.cursorOffset, fs.statSync(file).size);

    fs.appendFileSync(file, line({ type: 'assistant', timestamp: '2026-07-09T12:00:01Z', message: { role: 'assistant', content: 'two' } }));
    rowCursors.updateFileMetadata('direct-agent', {
      jsonlSize: fs.statSync(file).size,
      jsonlMtimeMs: fs.statSync(file).mtimeMs,
    });
    assert.ok(
      db.getSessionRowSourceCursorState('direct-agent').cursorLagBytes > 0,
      'watcher metadata exposes growth before ingest',
    );

    ingestJsonlFile(db.getDb(), {
      filePath: file,
      agentSessionId: 'direct-agent',
      ctmSessionId: 'direct-agent',
      provider: 'claude',
    });
    const refreshed = rowCursors.get('direct-agent');
    assert.equal(refreshed.cursorOffset, fs.statSync(file).size);
    assert.equal(db.getSessionRowSourceCursorState('direct-agent').fresh, true);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousV2Ingest === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = previousV2Ingest;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('delta publication preserves the actual row timestamp high-water', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-cursor-timestamp-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  try {
    rowCursors.clear();
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    replaceConversationFixture(db, 'timestamp-session', [
      { role: 'assistant', text: 'replace me', timestamp: '2026-07-09T14:00:00Z', uuid: 'shared-row' },
      { role: 'user', text: 'newer survivor', timestamp: '2026-07-09T16:00:00Z', uuid: 'newer-row' },
    ]);

    replaceConversationFixture(db, 'timestamp-session', [
      { role: 'user', text: 'newer survivor', timestamp: '2026-07-09T16:00:00Z', uuid: 'newer-row' },
      { role: 'assistant', text: 'older replacement', timestamp: '2026-07-09T13:00:00Z', uuid: 'shared-row' },
    ]);
    // v2 publishes the high-water as an ISO string with milliseconds; compare instants.
    assert.equal(Date.parse(rowCursors.get('timestamp-session').rowMaxTimestamp), Date.parse('2026-07-09T16:00:00Z'));
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('read-only oracle reports a missing cursor row as migration debt without mutating it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-cursor-covered-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  try {
    rowCursors.clear();
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    const sqlite = db.getDb();
    replaceConversationFixture(db, 'covered-session', [{
      role: 'user',
      text: 'covered',
      timestamp: '2026-07-09T13:00:00Z',
      uuid: 'covered-uuid',
    }]);
    sqlite.prepare(`
      INSERT INTO transcript_events
        (ctm_session_id, agent_session_id, provider, jsonl_path, seq, role, timestamp,
         content, byte_start, byte_end, event_hash, metadata_json, uuid)
      VALUES ('covered-session', 'covered-session', 'claude', '/tmp/covered.jsonl', 0,
              'user', '2026-07-09T13:00:00Z', 'covered', 0, 20, 'covered-hash', '{}', 'covered-uuid')
    `).run();
    sqlite.prepare('DELETE FROM transcript_row_backfill_cursors WHERE ctm_session_id = ?').run('covered-session');

    const snapshots = rowCursors.loadSnapshots(sqlite, { sourceIds: ['covered-session'] });
    const seeded = snapshots.get('covered-session');
    assert.equal(seeded.oracleState.pendingEvents, 1);
    assert.equal(seeded.oracleState.cursorLagEvents, 1);
    assert.equal(seeded.oracleState.rowBackfillCursorEventId, 0);
    assert.equal(seeded.oracleState.maxTranscriptEventId > 0, true);
    assert.equal(
      sqlite.prepare('SELECT 1 FROM transcript_row_backfill_cursors WHERE ctm_session_id = ?').get('covered-session'),
      undefined,
      'the freshness read never repairs or seeds storage',
    );
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('switching database ownership clears cursors from the prior database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-cursor-db-switch-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  try {
    rowCursors.clear();
    db = freshDb(dir);
    db.initDb(path.join(dir, 'first.db'));
    importConversationFixture(db, conversation('old-database-session', messages));
    assert.ok(rowCursors.get('old-database-session'));
    db.closeDb({ checkpointMode: 'NONE' });
    db.initDb(path.join(dir, 'second.db'));
    assert.equal(rowCursors.get('old-database-session'), null);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('publication reordering is resolved per field without regressing newer state', () => {
  rowCursors.clear();
  rowCursors.publish('ordered-source', {
    ctmSessionId: 'ordered-owner',
    rowCount: 10,
    maxRowId: 10,
    maxMessageIndex: 9,
    maxByteEnd: 100,
    rowMaxTimestamp: '2026-07-09T10:00:00Z',
    dense: true,
    jsonlSize: 100,
    jsonlMtimeMs: 100,
    cursorOffset: 100,
    parserVersion: 1,
    publishedAt: 200,
  });
  rowCursors.updateFileMetadata('ordered-source', {
    jsonlSize: 150,
    jsonlMtimeMs: 300,
    publishedAt: 300,
  });
  rowCursors.ingest([{
    sourceId: 'ordered-source',
    ctmSessionId: 'ordered-owner',
    rowCount: 20,
    maxRowId: 20,
    maxMessageIndex: 19,
    maxByteEnd: 200,
    rowMaxTimestamp: '2026-07-09T11:00:00Z',
    dense: true,
    jsonlSize: 120,
    jsonlMtimeMs: 250,
    cursorOffset: 120,
    parserVersion: 1,
    publishedAt: 250,
  }]);
  rowCursors.publish('ordered-source', { rowCount: 5, maxMessageIndex: 4, publishedAt: 150 });

  const cursor = rowCursors.get('ordered-source');
  assert.equal(cursor.rowCount, 20, 'newer HWM field publication is accepted');
  assert.equal(cursor.maxMessageIndex, 19);
  assert.equal(cursor.jsonlSize, 150, 'older worker snapshot cannot overwrite watcher size');
  assert.equal(cursor.jsonlMtimeMs, 300);
  assert.equal(cursor.publishedAt, 300);
  rowCursors.clear();
});

test('same-millisecond stale fields cannot regress state while partial fields still merge', () => {
  rowCursors.clear();
  try {
    rowCursors.publish('same-ms-source', {
      ctmSessionId: 'same-ms-source',
      rowCount: 8,
      publishedAt: 500,
    });
    rowCursors.publish('same-ms-source', {
      maxMessageIndex: 7,
      publishedAt: 500,
    });
    rowCursors.ingest([{
      sourceId: 'same-ms-source',
      ctmSessionId: 'same-ms-source',
      rowCount: 2,
      maxMessageIndex: 1,
      publishedAt: 500,
    }]);

    assert.equal(rowCursors.get('same-ms-source').rowCount, 8);
    assert.equal(rowCursors.get('same-ms-source').maxMessageIndex, 7);
  } finally {
    rowCursors.clear();
  }
});

test('worker transport includes only fields published after its revision checkpoint', () => {
  rowCursors.clear();
  try {
    rowCursors.publish('transport-source', {
      ctmSessionId: 'transport-owner',
      rowCount: 8,
      maxMessageIndex: 7,
      jsonlSize: 100,
      cursorOffset: 100,
    });
    const version = rowCursors.currentVersion();
    const revision = rowCursors.currentPublicationRevision();
    rowCursors.publish('transport-source', { rowCount: 9 });

    const [transported] = rowCursors.publishedAfter(version, { revisionFloor: revision });
    assert.equal(transported.rowCount, 9);
    assert.equal(Object.hasOwn(transported, 'jsonlSize'), false);
    assert.equal(Object.hasOwn(transported, 'cursorOffset'), false);
    assert.deepEqual(Object.keys(transported.fieldPublicationRevisions), ['rowCount']);
  } finally {
    rowCursors.clear();
  }
});

test('worker baseline transport includes requested sources and their canonical owners only', () => {
  rowCursors.clear();
  try {
    rowCursors.publish('owner-a', { ctmSessionId: 'owner-a', rowCount: 1 });
    rowCursors.publish('transport-a', { ctmSessionId: 'owner-a', jsonlSize: 10 });
    rowCursors.publish('owner-b', { ctmSessionId: 'owner-b', rowCount: 2 });
    rowCursors.publish('transport-b', { ctmSessionId: 'owner-b', jsonlSize: 20 });

    assert.deepEqual(rowCursors.transport([]), []);
    const transported = rowCursors.transport(['transport-b', 'missing-source']);
    assert.deepEqual(transported.map(item => item.sourceId), ['owner-b', 'transport-b']);
    assert.equal(transported[0].rowCount, 2);
    assert.equal(transported[1].jsonlSize, 20);
  } finally {
    rowCursors.clear();
  }
});

test('watcher awaits owner metadata persistence before publishing it to the registry', () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const watcher = require('../tests/helpers/source-slice').extractFunctionSource(serverSource, '_handleClaudeWatcherChange').text;
  assert.match(serverSource, /jsonlWatcher\.on\('file-change', \(evt\) => _handleClaudeWatcherChange\(evt, _transcriptDeltaCoalescer\)\)/,
    'the production listener must use the named handler and existing coalescer');
  const persistAt = watcher.indexOf("await _runCtmDbWorkerOp('updateAgentSessionFileMetadata'");
  const publishAt = watcher.indexOf('publishWatcherFileChange(');
  assert.ok(persistAt >= 0 && publishAt >= 0);
  assert.ok(persistAt < publishAt, 'durable watcher metadata must precede registry publication');
});

test('production Memda watcher publishes changed metadata before scheduling its targeted import', () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSource.indexOf('const _handleProviderRootFileEvent');
  const end = serverSource.indexOf("jsonlWatcher.on('file-new'", start);
  assert.ok(start >= 0 && end > start);
  const handler = serverSource.slice(start, end);
  const memdaStart = handler.indexOf("if (evt.provider === 'memda')");
  const memdaEnd = handler.indexOf('return;', memdaStart);
  const memdaHandler = handler.slice(memdaStart, memdaEnd);
  const publishAt = memdaHandler.indexOf('publishWatcherFileChange(');
  const importAt = memdaHandler.indexOf('requestTargetedConversationImport(');
  assert.ok(publishAt >= 0, 'Memda watcher must publish the changed cursor metadata immediately');
  assert.ok(importAt >= 0, 'Memda watcher must still schedule the durable importer');
  assert.ok(publishAt < importAt, 'freshness becomes stale before the asynchronous repersist begins');
  assert.match(memdaHandler, /sourceId:\s*evt\.sessionId/);
  assert.match(memdaHandler, /fileSize:\s*evt\.size/);
  assert.match(memdaHandler, /mtimeMs:\s*evt\.mtimeMs/);
});

test('seeded message and prompt poll preflight performs only the canonical source lookup over HTTP', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-cursor-http-poll-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousConversationV2 = process.env.CTM_CONVERSATION_V2_HISTORY;
  let db;
  let server;
  try {
    // v23: the legacy row oracle is gone. Availability is the v2 store's own indexed
    // COUNT; freshness must still be answered from the registry alone (0 SQL).
    process.env.CTM_CONVERSATION_V2_HISTORY = '1';
    rowCursors.clear();
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    importConversationFixture(db, conversation('http-poll-session', messages));
    db.seedRowCursorRegistry({ sourceIds: ['http-poll-session'], statFiles: false });
    const sqlite = db.getDb();
    const originalPrepare = sqlite.prepare;
    let prepareCalls = 0;
    let freshnessPrepareCalls = 0;
    let measuringFreshness = false;
    sqlite.prepare = function prepareSpy() {
      prepareCalls += 1;
      if (measuringFreshness) freshnessPrepareCalls += 1;
      return originalPrepare.apply(this, arguments);
    };
    server = http.createServer((req, res) => {
      try {
        const resolution = require('../lib/session-row-source-resolver')
          .resolveCanonicalRowSources(sqlite, 'http-poll-session');
        const available = db.sessionContentRowsAvailable('http-poll-session');
        measuringFreshness = true;
        const freshness = db.getSessionRowRegistryFreshness(resolution.sources.map((source) => source.id));
        measuringFreshness = false;
        res.end(JSON.stringify({ available, freshness, sourceIds: resolution.sources.map((source) => source.id) }));
      } catch (error) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: error.message }));
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const body = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/api/session/poll`, (response) => {
        let data = '';
        response.on('data', (chunk) => { data += chunk; });
        response.on('end', () => resolve(JSON.parse(data)));
      }).on('error', reject);
    });
    sqlite.prepare = originalPrepare;
    assert.equal(body.available, true);
    assert.equal(body.freshness.maxIndex, 0);
    assert.equal(body.freshness.rows, 1);
    assert.ok(body.freshness.version > 0);
    assert.deepEqual(body.sourceIds, ['http-poll-session']);
    assert.equal(freshnessPrepareCalls, 0, 'freshness stays registry-only');
    assert.equal(prepareCalls, 2, 'one indexed source lookup + the v2 store\'s one indexed availability COUNT');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousConversationV2 === undefined) delete process.env.CTM_CONVERSATION_V2_HISTORY;
    else process.env.CTM_CONVERSATION_V2_HISTORY = previousConversationV2;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('snapshot seeding batches sibling transcript probes by owner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-cursor-batch-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  try {
    rowCursors.clear();
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    const sqlite = db.getDb();
    db.dbFor('ctm_sessions').prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run('batch-owner');
    db.dbFor('agent_sessions').prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES ('batch-a', 'batch-owner'), ('batch-b', 'batch-owner')").run();
    const originalPrepare = sqlite.prepare;
    let transcriptFileProbes = 0;
    sqlite.prepare = function prepareSpy(sql) {
      if (/FROM transcript_files/i.test(String(sql))) transcriptFileProbes += 1;
      return originalPrepare.apply(this, arguments);
    };
    try {
      rowCursors.loadSnapshots(sqlite, { sourceIds: ['batch-owner', 'batch-a', 'batch-b'] });
    } finally {
      sqlite.prepare = originalPrepare;
    }
    assert.equal(transcriptFileProbes, 1);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bounded removal and session deletion invalidate only the owned cursor family', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-cursor-delete-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  try {
    rowCursors.clear();
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    const sqlite = db.getDb();
    db.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id) VALUES ('delete-owner'), ('keep-owner')").run();
    db.dbFor('agent_sessions').prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES ('delete-agent', 'delete-owner')").run();
    rowCursors.publish('delete-owner', { ctmSessionId: 'delete-owner', rowCount: 1 });
    rowCursors.publish('delete-agent', { ctmSessionId: 'delete-owner', rowCount: 1 });
    rowCursors.publish('keep-owner', { ctmSessionId: 'keep-owner', rowCount: 1 });
    assert.equal(rowCursors.size(), 3);

    db.deleteCtmSession('delete-owner');
    assert.equal(rowCursors.get('delete-owner'), null);
    assert.equal(rowCursors.get('delete-agent'), null);
    assert.ok(rowCursors.get('keep-owner'));
    assert.equal(rowCursors.size(), 1);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session deletion tombstones in-flight seeds and cold fallback cannot republish orphan rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-cursor-delete-race-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  try {
    rowCursors.clear();
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    const sqlite = db.getDb();
    db.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id) VALUES ('delete-race'), ('keep-race')").run();
    db.dbFor('agent_sessions').prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES ('delete-race-agent', 'delete-race'), ('keep-race-agent', 'keep-race')").run();
    const deletedFile = path.join(dir, 'delete-race.jsonl');
    const keptFile = path.join(dir, 'keep-race.jsonl');
    insertTranscriptFile(db, { sessionId: 'delete-race-agent', file: deletedFile, size: 10 });
    sqlite.prepare("UPDATE transcript_files SET ctm_session_id = 'delete-race' WHERE agent_session_id = 'delete-race-agent'").run();
    insertTranscriptFile(db, { sessionId: 'keep-race-agent', file: keptFile, size: 10 });
    sqlite.prepare("UPDATE transcript_files SET ctm_session_id = 'keep-race' WHERE agent_session_id = 'keep-race-agent'").run();
    replaceConversationFixture(db, 'delete-race', messages);
    replaceConversationFixture(db, 'keep-race', messages);
    sqlite.prepare("INSERT OR REPLACE INTO transcript_row_backfill_cursors (ctm_session_id, max_event_id) VALUES ('delete-race', 4), ('keep-race', 4)").run();

    const staleSeed = rowCursors.loadSnapshots(sqlite, {
      sourceIds: ['delete-race', 'delete-race-agent'],
    });
    db.deleteCtmSession('delete-race');

    assert.equal(db.countSessionMessageRows('delete-race'), 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM transcript_files WHERE ctm_session_id = 'delete-race'").get().n, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM transcript_row_backfill_cursors WHERE ctm_session_id = 'delete-race'").get().n, 0);
    assert.equal(db.countSessionMessageRows('keep-race'), 2);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM transcript_files WHERE ctm_session_id = 'keep-race'").get().n, 1);

    rowCursors.ingest([...staleSeed].map(([sourceId, cursor]) => ({ sourceId, ...cursor })));
    assert.equal(rowCursors.get('delete-race'), null);
    assert.equal(rowCursors.get('delete-race-agent'), null);
    assert.ok(rowCursors.get('keep-race'));

    const cold = db.getSessionRowSourceCursorState('delete-race');
    assert.equal(cold.rowCount, 0);
    assert.equal(rowCursors.get('delete-race'), null);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function extractNamedFunction(source, name) {
  const asyncStart = source.indexOf(`async function ${name}(`);
  const syncStart = source.indexOf(`function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : syncStart;
  assert.notEqual(start, -1, `${name} exists in server.js`);
  const paramsStart = source.indexOf('(', start);
  let paramsDepth = 0;
  let paramsEnd = -1;
  for (let i = paramsStart; i < source.length; i += 1) {
    if (source[i] === '(') paramsDepth += 1;
    if (source[i] === ')') paramsDepth -= 1;
    if (paramsDepth === 0) { paramsEnd = i; break; }
  }
  const brace = source.indexOf('{', paramsEnd);
  let depth = 0;
  for (let i = brace; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') depth -= 1;
    if (depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

test('actual prompt-version handler prepares no SQL when row cursors are seeded', async () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const helperSource = extractNamedFunction(serverSource, '_sessionPromptVersionFromRegistry');
  const functionSource = extractNamedFunction(serverSource, 'apiSessionPromptVersion');
  let prepareCalls = 0;
  const touchesSql = () => {
    prepareCalls += 1;
    throw new Error('seeded prompt-version path reached SQL');
  };
  const cursor = {
    ctmSessionId: 'prompt-version-seeded',
    rowCount: 2,
    maxRowId: 2,
    maxMessageIndex: 1,
    userPromptCount: 1,
    maxUserMessageIndex: 0,
    userPromptVersion: 1,
    rowMaxTimestamp: '2026-07-09T10:00:01.000Z',
    jsonlSize: 10,
    jsonlMtimeMs: 20,
    cursorOffset: 10,
    parserVersion: 1,
  };
  const sandbox = {
    SESSION_ID_RE: /^[a-z0-9-]+$/,
    _promptVersionHash: (value) => String(value),
    _promptVersionSummaryCache: new Map([['prompt-version-seeded', {
      source: 'message-index', cacheAvailable: true, userPromptCount: 1,
      lastPromptPreview: 'seeded prompt', promptFingerprint: 'prompt-fingerprint',
      indexPromptCount: 1,
    }]]),
    rowCursorRegistry: {
      resolveSources: () => ({ sources: [{ id: 'prompt-version-seeded' }] }),
      get: () => cursor,
      getOracleState: () => ({ pendingEvents: 0 }),
    },
    dbModule: { getSessionRowSourceCursorState: touchesSql },
    process: { env: {} },
    console,
    JSON,
  };
  vm.runInNewContext(`${helperSource}\n${functionSource}\nthis.handler = apiSessionPromptVersion;`, sandbox);
  let status = 0;
  let body = '';
  await sandbox.handler({}, {
    writeHead(code) { status = code; },
    end(value) { body = String(value || ''); },
  }, new URL('http://localhost/api/session/prompt-version?id=prompt-version-seeded'));

  assert.equal(status, 200);
  const firstVersion = JSON.parse(body).version;
  assert.match(firstVersion, /prompt-fingerprint/);
  assert.equal(prepareCalls, 0);

  Object.assign(cursor, {
    rowCount: 3,
    maxRowId: 3,
    maxMessageIndex: 2,
    rowMaxTimestamp: '2026-07-09T10:00:02.000Z',
    jsonlSize: 20,
    cursorOffset: 20,
  });
  body = '';
  await sandbox.handler({}, {
    writeHead(code) { status = code; },
    end(value) { body = String(value || ''); },
  }, new URL('http://localhost/api/session/prompt-version?id=prompt-version-seeded'));
  assert.equal(JSON.parse(body).version, firstVersion,
    'assistant-only growth must not change the prompt-version endpoint');
  assert.equal(prepareCalls, 0);
});

test('assistant-only append preserves the published user-prompt cursor and prompt cache key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-cursor-user-version-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  try {
    rowCursors.clear();
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    replaceConversationFixture(db, 'user-version', messages);
    db.seedRowCursorRegistry({ sourceIds: ['user-version'], statFiles: false });
    const beforeCursor = rowCursors.get('user-version');
    const beforeFreshness = db.getSessionRowRegistryFreshness(['user-version']);

    replaceConversationFixture(db, 'user-version', [...messages,
      { role: 'assistant', text: 'streamed assistant continuation', timestamp: '2026-07-09T10:00:02.000Z' },
    ]);
    const afterAssistant = rowCursors.get('user-version');
    const afterFreshness = db.getSessionRowRegistryFreshness(['user-version']);
    assert.equal(afterAssistant.userPromptCount, beforeCursor.userPromptCount);
    assert.equal(afterAssistant.maxUserMessageIndex, beforeCursor.maxUserMessageIndex);
    assert.equal(afterAssistant.userPromptVersion, beforeCursor.userPromptVersion);
    assert.deepEqual(afterFreshness, beforeFreshness);

    replaceConversationFixture(db, 'user-version', [...messages,
      { role: 'assistant', text: 'streamed assistant continuation', timestamp: '2026-07-09T10:00:02.000Z' },
      { role: 'user', text: 'second prompt', timestamp: '2026-07-09T10:00:03.000Z' },
    ]);
    const afterUser = rowCursors.get('user-version');
    assert.equal(afterUser.userPromptCount, Number(beforeCursor.userPromptCount) + 1);
    assert.ok(Number(afterUser.userPromptVersion) > Number(beforeCursor.userPromptVersion));
    assert.notDeepEqual(db.getSessionRowRegistryFreshness(['user-version']), beforeFreshness);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seeded prompt cache miss has no main-thread user-prompt reduction', () => {
  const serverSource = readServerPlusSessionMessages();
  const compute = extractNamedFunction(serverSource, '_computePromptMessagesFromFreshestSource');
  assert.doesNotMatch(compute, /indexMessages\.reduce\(/,
    'the read-pool summary already publishes the prompt count');
});

test('expired prompt endpoint cache skips full prompt work for assistant-only stream tail', async () => {
  const serverSource = readServerPlusSessionMessages();
  const loadSource = extractNamedFunction(serverSource, '_loadPromptMessagesFromFreshestSource');
  const computeSource = extractNamedFunction(serverSource, '_computePromptMessagesFromFreshestSource');
  const handlerSource = extractNamedFunction(serverSource, 'apiSessionPrompts');
  const sessionId = 'assistant-tail-expired';
  const durableMessages = Array.from({ length: 250 }, (_, index) => ({
    role: 'user',
    text: `durable prompt ${index}`,
    timestamp: `2026-07-09T10:${String(index % 60).padStart(2, '0')}:00.000Z`,
  }));
  const responsePrompts = durableMessages.map(({ text, timestamp }) => ({ text, timestamp }));
  let fullListTraversals = 0;
  const indexMessages = new Proxy(durableMessages, {
    get(target, property, receiver) {
      const numeric = typeof property === 'string' && /^\d+$/.test(property);
      if (property === Symbol.iterator || property === 'map' || property === 'filter' || numeric) {
        fullListTraversals += 1;
        throw new Error(`main thread traversed durable prompts via ${String(property)}`);
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const indexSummary = {
    sourceIds: [sessionId],
    cacheAvailable: true,
    userPromptCount: durableMessages.length,
    lastPromptPreview: durableMessages[durableMessages.length - 1].text,
    promptFingerprint: 'durable-fingerprint',
  };
  const counters = { offthread: 0, exclusions: 0, summaries: 0 };
  const sandbox = {
    SESSION_ID_RE: /^[a-z0-9-]+$/,
    CTM_PROMPT_INDEX_RESOLVE_IN_WORKER: true,
    PROMPT_PREVIEW_CACHE_TTL_MS: 10,
    PROMPT_PREVIEW_CACHE_MAX: 200,
    LARGE_SESSION_TAIL_READ_BYTES: 1024,
    _promptPreviewCache: new Map([[sessionId, {
      key: 'u1:249:250', at: 0, result: { promptMessages: indexMessages },
    }]]),
    _promptPreviewFreshnessKey: () => 'u1:249:250',
    _promptComputeFlight: { run: async (_key, compute) => compute() },
    _rememberPromptVersionSummary() {},
    _messageIndexPromptSourceIds: () => [sessionId],
    _computeUserPromptIndexOffThread: async () => {
      counters.offthread += 1;
      return {
        messages: indexMessages,
        responsePrompts,
        summary: indexSummary,
        userPromptTailIdentityKeys: ['durable-tail-key'],
        _resolvedSourceIds: [sessionId],
      };
    },
    _promptRowsFreshness: () => ({ fresh: true, state: 'fresh', staleSourceIds: [], presentSourceIds: [sessionId] }),
    _mergeSessionMessagesWithStreamTail: (_id, base, options = {}) => {
      const assistantEvent = {
        type: 'assistant', text: 'assistant-only live output', timestamp: '2026-07-09T11:00:00.000Z',
      };
      const events = options.eventFilter
        ? [assistantEvent].filter(options.eventFilter)
        : [assistantEvent];
      return events.length === 0
        ? { messages: base, added: 0, identity: { conversationSourceIds: [sessionId] } }
        : {
            messages: [...base, { role: 'assistant', text: assistantEvent.text, timestamp: assistantEvent.timestamp }],
            added: 1,
            identity: { conversationSourceIds: [sessionId] },
          };
    },
    streamEventToMessage: (event) => ({ role: event.type, text: event.text, timestamp: event.timestamp }),
    promptIdentityKey: (message) => `${message.role}:${message.timestamp}:${message.text}`,
    _applySessionMessageExclusions: (_id, values) => {
      counters.exclusions += 1;
      return values;
    },
    _promptSummaryFromMessages: (values, sourceIds) => {
      counters.summaries += 1;
      return {
        sourceIds,
        promptFingerprint: 'recomputed',
        lastPromptPreview: values.at(-1)?.text || '',
        userPromptCount: values.length,
      };
    },
    _sourceWithStreamTail: (source) => `${source}+stream-tail`,
    _promptTextFromMessage: (message) => message?.text || '',
    _promptTimestampFromMessage: (message) => message?.timestamp || '',
    _loadConversationTimelineProjection: async () => { throw new Error('unexpected timeline fallback'); },
    _resolveAllSessionFiles: () => [],
    _catchUpTranscriptStoreForSession() {},
    _perfTracker: {
      runSyncProbed: (_name, fn) => fn(),
      shouldLogPerf: () => false,
    },
    _apiSessionPromptsLoadHistogram: { record() {} },
    sessions: new Map(),
    setImmediate,
    Date: class extends Date { static now() { return 100; } },
    console,
    JSON,
  };
  vm.runInNewContext(
    // server.js's _loadPromptMessagesFromFreshestSource now dispatches the moved
    // _computePromptMessagesFromFreshestSource through sessionMessagesApi; bind that export to the
    // extracted function so the real body still runs.
    `${loadSource}\n${computeSource}\n${handlerSource}\n`
      + 'const sessionMessagesApi = { _computePromptMessagesFromFreshestSource };\nthis.handler = apiSessionPrompts;',
    sandbox,
  );
  let status = 0;
  let body = '';
  await sandbox.handler({}, {
    writeHead(code) { status = code; },
    end(value) { body = String(value || ''); },
  }, new URL(`http://localhost/api/session/prompts?id=${sessionId}`));

  assert.equal(status, 200);
  assert.equal(JSON.parse(body).count, responsePrompts.length);
  assert.equal(counters.offthread, 1, 'expired cache refreshes the durable index off-thread');
  assert.equal(counters.exclusions, 0, 'assistant-only tail does not rerun exclusions over prompts');
  assert.equal(counters.summaries, 0, 'assistant-only tail reuses the worker summary');
  assert.equal(fullListTraversals, 0, 'main endpoint must return the worker-materialized projection');

  body = '';
  await sandbox.handler({}, {
    writeHead(code) { status = code; },
    end(value) { body = String(value || ''); },
  }, new URL(`http://localhost/api/session/prompts?id=${sessionId}&refresh=1`));
  assert.equal(status, 200);
  assert.equal(JSON.parse(body).count, responsePrompts.length);
  assert.equal(counters.offthread, 2, 'explicit refresh also recomputes only on the read pool');
  assert.equal(counters.exclusions, 0);
  assert.equal(counters.summaries, 0);
  assert.equal(fullListTraversals, 0);
});

test('read-pool snapshot capture clocks reject a stale boot response after a newer publication', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-cursor-capture-race-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  try {
    rowCursors.clear();
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    replaceConversationFixture(db, 'capture-race', messages);
    const stale = rowCursors.loadSnapshots(db.getDb(), { sourceIds: ['capture-race'] }).get('capture-race');
    assert.ok(Number(stale.publishedAt) > 0, 'snapshot is stamped when the read begins');
    assert.equal(Number(stale.fieldPublishedAt.rowCount), Number(stale.publishedAt));

    rowCursors.publish('capture-race', {
      ctmSessionId: 'capture-race',
      rowCount: 9,
      maxMessageIndex: 8,
      publishedAt: stale.publishedAt + 1,
    });
    rowCursors.ingest([{ sourceId: 'capture-race', ...stale }]);
    assert.equal(rowCursors.get('capture-race').rowCount, 9);
    assert.equal(rowCursors.get('capture-race').maxMessageIndex, 8);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('registry hard bound evicts complete oldest owner families', () => {
  const previousMax = process.env.CTM_ROW_CURSOR_REGISTRY_MAX_ENTRIES;
  try {
    process.env.CTM_ROW_CURSOR_REGISTRY_MAX_ENTRIES = '3';
    rowCursors.clear();
    rowCursors.publish('bound-owner-a', { ctmSessionId: 'bound-owner-a', rowCount: 1 });
    rowCursors.publish('bound-agent-a', { ctmSessionId: 'bound-owner-a', rowCount: 1 });
    rowCursors.publish('bound-owner-b', { ctmSessionId: 'bound-owner-b', rowCount: 1 });
    rowCursors.publish('bound-agent-b', { ctmSessionId: 'bound-owner-b', rowCount: 1 });

    assert.ok(rowCursors.size() <= 3);
    assert.equal(rowCursors.get('bound-owner-a'), null);
    assert.equal(rowCursors.get('bound-agent-a'), null);
    assert.ok(rowCursors.get('bound-owner-b'));
    assert.ok(rowCursors.get('bound-agent-b'));
    assert.deepEqual(rowCursors.forCtmSession('bound-owner-b').map((entry) => entry.sourceId).sort(),
      ['bound-agent-b', 'bound-owner-b']);
  } finally {
    rowCursors.clear();
    if (previousMax === undefined) delete process.env.CTM_ROW_CURSOR_REGISTRY_MAX_ENTRIES;
    else process.env.CTM_ROW_CURSOR_REGISTRY_MAX_ENTRIES = previousMax;
  }
});
