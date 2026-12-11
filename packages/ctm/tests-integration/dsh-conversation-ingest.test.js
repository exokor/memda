'use strict';

// The store half of the dsh transcript tests (the writer half is
// tests/dsh-transcript.test.js). Integration tier: it opens
// a real cloned store through db.js.
//
//  1. The ingest lane takes a hand-written Claude-shaped `provider:'dsh'` JSONL and yields
//      user and assistant items (packages/shared/conversation-admission.js aliases dsh -> claude).
//  2. A dsh-root transcript is never enrolled into source_archive_manifest or
//      session_resume_lineage (no CHECK-widening migration is needed).

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const { ensureTranscriptTables, ingestJsonlFile } = require('../lib/transcript-store');

// The v2 transcript ingest lane is only reachable under Node's test harness when this is '1'
// (lib/transcript-store.js _conversationV2Enabled). Set in before(), restored in after().
let priorV2Ingest;
test.before(() => {
  priorV2Ingest = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
});
test.after(() => {
  if (priorV2Ingest === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = priorV2Ingest;
});

// One real store per test: a cloned schema (the current migration ladder, so both v33 durability
// tables and the whole v2 conversation table set exist), closed and removed on exit.
function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-transcript-'));
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const db = dbModule.getDb();
    ensureTranscriptTables(db, { skipFtsBackfill: true });
    return fn({ dir, db });
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: the store may already be closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const DSH_CWD = '/tmp/dsh-fixture/ws';
const DSH_SESSION = '5e556ee9-5e55-445a-8574-6e5dcc4c688d';

// The row shapes, hand-written as a Claude-shaped JSONL: user text, assistant thinking,
// assistant text, tool_use, tool_result, assistant text — the six row shapes.
function handWrittenDshRows() {
  const at = (n) => `2026-10-29T10:00:0${n}.000Z`;
  return [
    {
      provider: 'dsh', version: 'dsh-acp-jsonl-v1', sessionId: DSH_SESSION, uuid: 'u-1', parentUuid: null,
      cwd: DSH_CWD, timestamp: at(0), type: 'user', clientMessageId: 'cm-1',
      message: { role: 'user', content: [{ type: 'text', text: 'make a file' }] },
    },
    {
      provider: 'dsh', version: 'dsh-acp-jsonl-v1', sessionId: DSH_SESSION, uuid: 'a-1', parentUuid: 'u-1',
      cwd: DSH_CWD, timestamp: at(1), type: 'assistant',
      message: { id: 'm-1', role: 'assistant', model: null, content: [{ type: 'thinking', thinking: 'I should list files.' }] },
    },
    {
      provider: 'dsh', version: 'dsh-acp-jsonl-v1', sessionId: DSH_SESSION, uuid: 'a-2', parentUuid: 'a-1',
      cwd: DSH_CWD, timestamp: at(2), type: 'assistant',
      message: { id: 'm-2', role: 'assistant', model: null, content: [{ type: 'text', text: 'Listing the workspace.' }] },
    },
    {
      provider: 'dsh', version: 'dsh-acp-jsonl-v1', sessionId: DSH_SESSION, uuid: 'a-3', parentUuid: 'a-2',
      cwd: DSH_CWD, timestamp: at(3), type: 'assistant',
      message: { id: 'tool-toolu_1', role: 'assistant', model: null, content: [{ type: 'tool_use', id: 'toolu_1', name: 'bash', input: { command: 'ls' } }] },
    },
    {
      provider: 'dsh', version: 'dsh-acp-jsonl-v1', sessionId: DSH_SESSION, uuid: 'u-2', parentUuid: 'a-3',
      cwd: DSH_CWD, timestamp: at(4), type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '(no output)', is_error: false }] },
    },
    {
      provider: 'dsh', version: 'dsh-acp-jsonl-v1', sessionId: DSH_SESSION, uuid: 'a-4', parentUuid: 'u-2',
      cwd: DSH_CWD, timestamp: at(5), type: 'assistant',
      message: { id: 'm-3', role: 'assistant', model: null, content: [{ type: 'text', text: 'done: 1 file' }] },
    },
  ];
}

function writeDshFile(dir, rows, name = `${DSH_SESSION}.jsonl`) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

// --- suite 1: the ingest lane ---------------------

describe('dsh transcript ingest', () => {
  test('the registry entry makes the ingest lane ACCEPT a provider:dsh Claude-shaped file', () => {
    withStore(({ dir, db }) => {
      const file = writeDshFile(dir, handWrittenDshRows());
      const result = ingestJsonlFile(db, {
        filePath: file,
        agentSessionId: DSH_SESSION,
        ctmSessionId: DSH_SESSION,
        provider: 'dsh',
      });
      // What step 1 asks first: is the file refused? It is not — it parses into the lane's own
      // message stream (3 here: the human prompt plus the two assistant text rows; the reasoning and
      // tool rows are not conversation text).
      assert.ok(!result.refused, `ingest refused: ${result.refused}`);
      assert.equal(result.parsed, 3);
    });
  });

  test('the lane yields user and assistant items for a provider:dsh file', () => {
    // dsh rows are Claude-shaped, so packages/shared/conversation-admission.js aliases dsh -> claude and the
    // parsed rows are admitted as conversation text instead of being dropped as 'unknown_provider'.
    withStore(({ dir, db }) => {
      const file = writeDshFile(dir, handWrittenDshRows());
      ingestJsonlFile(db, {
        filePath: file,
        agentSessionId: DSH_SESSION,
        ctmSessionId: DSH_SESSION,
        provider: 'dsh',
      });
      const items = db.prepare(
        'SELECT kind, provenance, text FROM conversation_text_items_v2 WHERE session_id=? ORDER BY item_id',
      ).all(DSH_SESSION);
      const kinds = items.map((item) => item.kind);
      assert.ok(kinds.includes('user_prompt'), `expected a user item, got ${JSON.stringify(kinds)}`);
      assert.ok(kinds.includes('assistant_final'), `expected assistant items, got ${JSON.stringify(kinds)}`);
      assert.deepEqual(
        items.filter((item) => item.kind === 'user_prompt').map((item) => item.text),
        ['make a file'],
      );
      assert.ok(
        items.filter((item) => item.kind === 'assistant_final').map((item) => item.text).includes('done: 1 file'),
        `expected the final assistant text, got ${JSON.stringify(items)}`,
      );
    });
  });

  test('providerAdapterKind("dsh") is the compound-log lane and historySourceSupport accepts it', () => {
    const registry = require('../lib/conversation-source-registry');
    assert.equal(registry.providerAdapterKind('dsh'), 'compound-log');
    assert.equal(registry.isLogAdapterProvider('dsh'), true);
    const support = registry.historySourceSupport('dsh', 'compound-log');
    assert.equal(support.supported, true);
    assert.equal(support.enabled, true);
  });
});

// --- suite 2: no durability enrollment ------------------------------

describe('dsh is never enrolled in the durability tables', () => {
  test('both tables CHECK their provider list, so a dsh row cannot be written at all', () => {
    withStore(({ db }) => {
      const sqlOf = (table) => String(
        db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table).sql,
      );
      const manifestSql = sqlOf('source_archive_manifest');
      const lineageSql = sqlOf('session_resume_lineage');
      assert.match(manifestSql, /provider\s+IN\s*\('claude',\s*'codex',\s*'memda'\)/i);
      assert.match(lineageSql, /provider\s+IN\s*\('claude',\s*'codex'\)/i);
      assert.doesNotMatch(manifestSql, /'dsh'/);
      assert.doesNotMatch(lineageSql, /'dsh'/);

      // The direct proof that enrollment would need a CHECK-widening migration (the lead's call).
      assert.throws(() => db.prepare(
        `INSERT INTO source_archive_manifest (source_path, provider, member_kind, unit_id, state, state_changed_at_ms)
         VALUES ('/tmp/dsh-transcripts/x.jsonl', 'dsh', 'main', 'x', 'hot', 0)`,
      ).run(), /CHECK constraint failed/i);
      assert.throws(() => db.prepare(
        `INSERT INTO session_resume_lineage (agent_session_id, provider, source_ctm_session_id, seed_path, seed_bytes, seed_sha256, coverage_json, created_at_ms)
         VALUES ('acp-1', 'dsh', 'c1', '/tmp/dsh-transcripts/x.jsonl', 0, '', '{}', 0)`,
      ).run(), /CHECK constraint failed/i);
    });
  });

  test('the archiver has no dsh branch, and a dsh ingest writes neither table', async () => {
    const archiver = require('../lib/transcript-archiver');
    // runArchiveCycle walks exactly three providers: claude (projectsRoot), codex and memda
    // (lib/transcript-archiver.js:776-793). discoverFlatUnits refuses any other provider outright
    // (lib/transcript-archiver.js:720) — the dsh root feeds the file watcher, not this.
    assert.deepEqual(
      await archiver.discoverFlatUnits({ provider: 'dsh', root: '/tmp/dsh-transcripts', store: {} }),
      { units: [], nextAfter: '' },
    );

    withStore(({ dir, db }) => {
      const dshDir = path.join(dir, 'dsh-transcripts');
      fs.mkdirSync(dshDir, { recursive: true });
      const file = writeDshFile(dshDir, handWrittenDshRows());
      const result = ingestJsonlFile(db, {
        filePath: file,
        agentSessionId: DSH_SESSION,
        ctmSessionId: DSH_SESSION,
        provider: 'dsh',
      });
      assert.ok(!result.refused, `ingest refused: ${result.refused}`);
      // The resume-lineage writer is lib/storage/resume-lineage-store.js:7 via lib/resume-lineage.js:51,
      // reached only from the Claude/Codex resume flow (lib/api/resume-from-store.js:102,138); the
      // archive writer is lib/transcript-manifest-store.js:124 via the archiver. Neither is on any dsh
      // path.
      assert.equal(db.prepare('SELECT count(*) AS n FROM source_archive_manifest').get().n, 0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM session_resume_lineage').get().n, 0);
    });
  });
});
