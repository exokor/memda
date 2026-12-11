'use strict';

// The
// off-thread FTS corpus reply's conversationRows carried every column
// queryCanonicalSessionConversations selects, including full-length first_message. On a
// large corpus that is thousands of rows / tens of MiB, most of it first_message alone --
// past the read-pool's 8 MiB default bound, so the read-pool client rejected the reply and
// every search silently degraded to metadata-only. These tests pin the fix: conversationRows
// are projected to 12 fields with first_message clamped to 240 chars, the byte bound is
// charged per-row so an oversize corpus throws before the whole result is materialized, the
// registry declares an explicit maxOutputBytes, and analysisRows are read from TELEMETRY
// (not the firehose `db` handle).

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const {
  querySessionSearchFtsCorpus,
  projectSearchConversationRow,
  SEARCH_CONVERSATION_ROW_FIELDS,
} = require('../lib/session-search-query');
const { createStreamingByteBound } = require('../lib/read-pool-output-bound');

function buildCoreSchema(db) {
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY,
      project_path TEXT,
      cwd TEXT,
      title TEXT,
      created_at TEXT,
      provider TEXT
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      project_path TEXT,
      title TEXT,
      first_message TEXT,
      last_user_content TEXT,
      first_assistant_text TEXT,
      rename_name TEXT,
      git_branch TEXT,
      file_size INTEGER,
      created_at TEXT,
      modified_at TEXT,
      updated_at TEXT,
      hostname TEXT,
      model_provider TEXT,
      provider TEXT,
      model TEXT,
      model_selected TEXT,
      model_source TEXT,
      model_observed_at INTEGER,
      model_last_turn TEXT,
      user_msg_count INTEGER
    );
  `);
}

function buildFirehoseSchema(db) {
  // querySessionSearchFtsCorpus only needs conversation_sources to EXIST (a marker table
  // that gates whether canonical conversation rows are queried at all); no columns read
  // from it directly.
  db.exec('CREATE TABLE conversation_sources (id INTEGER PRIMARY KEY);');
}

function buildTelemetrySchema(db) {
  db.exec(`
    CREATE TABLE session_analyses (
      ctm_session_id TEXT PRIMARY KEY,
      title TEXT,
      summary TEXT,
      analyzed_at TEXT
    );
  `);
}

function insertSession(core, insert, index, firstMessage) {
  const id = `sess-${index}`;
  insert.run(
    id, id, `/proj/${index}`, `Session ${index}`, firstMessage,
    '', '', '', 'main', 1024,
    '2026-09-21T00:00:00.000Z', '2026-09-21T00:00:00.000Z', '2026-09-21T00:00:00.000Z',
    'host-a', 'anthropic', 'anthropic', 'claude', '', '', 0, '', 3,
  );
}

test('projected conversationRows for 3,000 sessions with 60 KB first_message fit under 2 MiB', () => {
  const firehose = new Database(':memory:');
  const core = new Database(':memory:');
  const telemetry = new Database(':memory:');
  try {
    buildFirehoseSchema(firehose);
    buildCoreSchema(core);
    buildTelemetrySchema(telemetry);

    const insert = core.prepare(`
      INSERT INTO agent_sessions (
        agent_session_id, ctm_session_id, project_path, title, first_message,
        last_user_content, first_assistant_text, rename_name, git_branch, file_size,
        created_at, modified_at, updated_at, hostname, model_provider, provider, model,
        model_selected, model_source, model_observed_at, model_last_turn, user_msg_count
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const bigFirstMessage = 'x'.repeat(60 * 1024);
    const insertMany = core.transaction((count) => {
      for (let i = 0; i < count; i++) insertSession(core, insert, i, bigFirstMessage);
    });
    insertMany(3000);

    const byteBound = createStreamingByteBound('searchSessionFtsCorpus', 8 * 1024 * 1024);
    const result = querySessionSearchFtsCorpus(firehose, {
      query: 'test',
      terms: ['test'],
      coreDb: core,
      telemetryDb: telemetry,
      byteBound,
    });

    assert.equal(result.conversationRows.length, 3000, 'all 3,000 rows survive projection');
    const payloadBytes = Buffer.byteLength(JSON.stringify(result));
    assert.ok(
      payloadBytes < 2 * 1024 * 1024,
      `projected payload should be < 2 MiB, was ${payloadBytes} bytes`,
    );
    for (const row of result.conversationRows) {
      assert.deepEqual(Object.keys(row).sort(), [...SEARCH_CONVERSATION_ROW_FIELDS].sort());
      assert.ok(row.first_message.length <= 240, 'first_message clamped to 240 chars');
    }
  } finally {
    firehose.close();
    core.close();
    telemetry.close();
  }
});

test('read-pool-op-registry declares a positive numeric maxOutputBytes for searchSessionFtsCorpus', () => {
  const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');
  const entry = READ_POOL_OPS.searchSessionFtsCorpus;
  assert.ok(entry, 'searchSessionFtsCorpus should be registered');
  assert.equal(typeof entry.maxOutputBytes, 'number');
  assert.ok(entry.maxOutputBytes > 0, 'maxOutputBytes must be declared explicitly, not inherited as 0/absent');
});

test('analysisRows are read from the TELEMETRY handle, not the firehose handle', () => {
  const firehose = new Database(':memory:');
  const core = new Database(':memory:');
  const telemetry = new Database(':memory:');
  try {
    buildFirehoseSchema(firehose);
    buildCoreSchema(core);
    buildTelemetrySchema(telemetry);

    const insertAnalysis = telemetry.prepare(
      'INSERT INTO session_analyses (ctm_session_id, title, summary, analyzed_at) VALUES (?, ?, ?, ?)',
    );
    for (let i = 0; i < 5; i++) {
      insertAnalysis.run(`analysis-${i}`, `Title ${i}`, `Summary ${i}`, '2026-09-21T00:00:00.000Z');
    }

    const result = querySessionSearchFtsCorpus(firehose, {
      query: 'test',
      terms: ['test'],
      coreDb: core,
      telemetryDb: telemetry,
    });
    assert.equal(result.analysisRows.length, 5);

    // When only the FIREHOSE handle has a session_analyses table (not telemetry),
    // analysisRows must stay [] -- session_analyses is a TELEMETRY-domain table.
    const firehoseWithAnalyses = new Database(':memory:');
    const emptyTelemetry = new Database(':memory:');
    try {
      buildFirehoseSchema(firehoseWithAnalyses);
      buildTelemetrySchema(firehoseWithAnalyses); // table exists on firehose only
      const resultFirehoseOnly = querySessionSearchFtsCorpus(firehoseWithAnalyses, {
        query: 'test',
        terms: ['test'],
        coreDb: core,
        telemetryDb: emptyTelemetry,
      });
      assert.deepEqual(resultFirehoseOnly.analysisRows, []);
    } finally {
      firehoseWithAnalyses.close();
      emptyTelemetry.close();
    }
  } finally {
    firehose.close();
    core.close();
    telemetry.close();
  }
});

test('an abusive byte bound rejects the corpus before all rows are projected', () => {
  const firehose = new Database(':memory:');
  const core = new Database(':memory:');
  const telemetry = new Database(':memory:');
  try {
    buildFirehoseSchema(firehose);
    buildCoreSchema(core);
    buildTelemetrySchema(telemetry);

    const insert = core.prepare(`
      INSERT INTO agent_sessions (
        agent_session_id, ctm_session_id, project_path, title, first_message,
        last_user_content, first_assistant_text, rename_name, git_branch, file_size,
        created_at, modified_at, updated_at, hostname, model_provider, provider, model,
        model_selected, model_source, model_observed_at, model_last_turn, user_msg_count
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const bigFirstMessage = 'x'.repeat(60 * 1024);
    const insertMany = core.transaction((count) => {
      for (let i = 0; i < count; i++) insertSession(core, insert, i, bigFirstMessage);
    });
    insertMany(3000);

    const byteBound = createStreamingByteBound('searchSessionFtsCorpus', 1024);
    assert.throws(
      () => querySessionSearchFtsCorpus(firehose, {
        query: 'test',
        terms: ['test'],
        coreDb: core,
        telemetryDb: telemetry,
        byteBound,
      }),
      (error) => {
        assert.equal(error.code, 'CTM_READ_POOL_OUTPUT_TOO_LARGE');
        return true;
      },
    );
    // The throw fires at the row that crosses the bound -- not after all 3,000 rows were
    // projected and accumulated. A ~500 byte projected row plus the 1024-byte bound means
    // the running total must stay within a couple of rows' worth of the bound, nowhere
    // close to the ~1.5 MiB the full 3,000-row corpus would otherwise reach.
    assert.ok(byteBound.bytes < 4096, `byteBound.bytes should stay small on early reject, was ${byteBound.bytes}`);
  } finally {
    firehose.close();
    core.close();
    telemetry.close();
  }
});

test('projectSearchConversationRow returns exactly the 12 declared fields with safe defaults', () => {
  const projected = projectSearchConversationRow({
    ctm_session_id: 'abc',
    project_path: '/p',
    title: 'T',
    first_message: 'y'.repeat(500),
    git_branch: 'main',
    // file_size, session_created_at, imported_at, hostname, model_provider, model_id,
    // user_msg_count intentionally omitted to exercise the missing-field defaults.
  });
  assert.deepEqual(Object.keys(projected).sort(), [...SEARCH_CONVERSATION_ROW_FIELDS].sort());
  assert.equal(projected.first_message.length, 240);
  assert.equal(projected.file_size, 0);
  assert.equal(projected.user_msg_count, 0);
  assert.equal(projected.hostname, '');
});
