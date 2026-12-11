'use strict';

//
// On a split DB, agent_sessions lives in core.db, NOT in the base/firehose file. Every worker-side
// catchUpTranscriptFiles call must therefore carry the core handle, or resolveOwningCtmSessionId
// (lib/transcript-store.js:1457) reads the base file, its catch swallows the missing-table error and
// returns '', and the ingest commits the SELF-LINK (ctm_session_id === agent_session_id) at
// lib/transcript-store.js:1825-1826. The reader then queries by the real CTM id, finds no source, and
// the box-side history entry is refused.
//
// These tests model that split without booting the server: a bare better-sqlite3 base handle that has
// the transcript tables and NO agent_sessions, a separate core handle that owns the mapping, and a
// real Codex rollout JSONL on disk.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const Database = require('better-sqlite3');
const { catchUpTranscriptFiles, ensureTranscriptTables } = require('../lib/transcript-store');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const AGENT_ID = '5e550792-5e55-71ee-8530-56d9ac333b1d';
const OWNER_CTM_ID = 'ctm-real';
const ROLLOUT_NAME = `rollout-2026-11-06T10-00-00-${AGENT_ID}.jsonl`;

const line = (row) => `${JSON.stringify(row)}\n`;

function codexRollout() {
  return [
    line({
      type: 'session_meta',
      timestamp: '2026-11-06T10:00:00.000Z',
      payload: { id: AGENT_ID, cwd: '/repo', originator: 'codex-tui', cli_version: '0.132.0' },
    }),
    line({
      type: 'event_msg',
      timestamp: '2026-11-06T10:00:01.000Z',
      payload: { type: 'user_message', message: 'who owns this rollout?' },
    }),
    line({
      type: 'response_item',
      timestamp: '2026-11-06T10:00:02.000Z',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'the core handle says ctm-real' }],
      },
    }),
  ].join('');
}

// base = the firehose/base file (transcript tables, deliberately NO agent_sessions);
// core = the split core.db sibling (agent_sessions only).
function withSplitFixture(t, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-owner-core-'));
  const basePath = path.join(dir, 'task-manager.db');
  const corePath = path.join(dir, 'core.db');
  const rolloutPath = path.join(dir, ROLLOUT_NAME);

  let base = null;
  let core = null;
  t.after(() => {
    try { base?.close(); } catch {}
    try { core?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  fs.writeFileSync(rolloutPath, codexRollout());

  base = new Database(basePath);
  ensureTranscriptTables(base, { skipFtsBackfill: true });

  core = new Database(corePath);
  core.exec('CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT NOT NULL)');
  core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?, ?)')
    .run(AGENT_ID, OWNER_CTM_ID);

  return fn({ dir, base, core, basePath, corePath, rolloutPath });
}

function committedOwner(base) {
  const row = base.prepare('SELECT ctm_session_id FROM transcript_files WHERE agent_session_id = ?').get(AGENT_ID);
  return row ? String(row.ctm_session_id || '') : null;
}

test('the base handle really has no agent_sessions (the split this fix is about)', (t) => {
  withSplitFixture(t, ({ base }) => {
    const table = base
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_sessions'")
      .get();
    assert.equal(table, undefined, 'base file must not carry agent_sessions');
  });
});

test('catchUpTranscriptFiles with the core handle commits the real owner, not the self-link', (t) => {
  withSplitFixture(t, ({ base, core, rolloutPath }) => {
    const result = catchUpTranscriptFiles(base, {
      sessionId: AGENT_ID,
      filePaths: [rolloutPath],
      providerByAgentId: { [AGENT_ID]: 'codex' },
      coreDb: core,
    });

    assert.ok(result && typeof result === 'object', 'catch-up returns a run result');
    assert.ok(Number(result.inserted || 0) > 0, 'the rollout produced transcript rows');
    assert.equal(committedOwner(base), OWNER_CTM_ID, 'owner comes from core.agent_sessions');
  });
});

// The defect, reproduced directly: with coreDb omitted
// the owner read resolves '' against the base file and the ingest commits the self-link.
test('without the core handle the same ingest self-links', (t) => {
  withSplitFixture(t, ({ base, rolloutPath }) => {
    catchUpTranscriptFiles(base, {
      sessionId: AGENT_ID,
      filePaths: [rolloutPath],
      providerByAgentId: { [AGENT_ID]: 'codex' },
    });

    assert.equal(committedOwner(base), AGENT_ID, 'no coreDb -> ctm_session_id falls back to the agent id');
  });
});

// second half: drive api-prompts.js's REAL worker fallback (runTranscriptIngest's
// `!isMainThread` branch at api-prompts.js:212) — no server boot, no transcriptIngestRunner armed.
// A worker thread is required because that branch is exactly the non-main-thread path; inside it we
// swap db.js's getDb/getDomainDb for the two split handles before api-prompts.js is loaded.
const WORKER_SOURCE = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');

(async () => {
  const dbModule = require(path.join(workerData.root, 'db.js'));
  const base = new Database(workerData.basePath);
  const core = new Database(workerData.corePath);
  dbModule.getDb = () => base;
  dbModule.getDomainDb = (domain) => (domain === 'core' ? core : base);

  const prompts = require(path.join(workerData.root, 'api-prompts.js'));
  const stat = fs.statSync(workerData.rolloutPath);
  const parsed = {
    sessionId: workerData.agentId,
    agent: 'codex',
    fileSize: stat.size,
    modifiedAt: stat.mtime.toISOString(),
  };
  await prompts._ingestTranscriptStoreForParsedFile(workerData.rolloutPath, parsed, {});
  const row = base
    .prepare('SELECT ctm_session_id FROM transcript_files WHERE agent_session_id = ?')
    .get(workerData.agentId);
  parentPort.postMessage({
    ok: true,
    ctmSessionId: row ? String(row.ctm_session_id || '') : null,
  });
})().catch((error) => {
  parentPort.postMessage({ ok: false, error: String((error && error.stack) || error) });
});
`;

test('api-prompts worker fallback threads the core handle (runTranscriptIngest off-main)', async (t) => {
  await new Promise((resolve, reject) => {
    withSplitFixture(t, (fixture) => {
      const worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: {
          root: PROJECT_ROOT,
          basePath: fixture.basePath,
          corePath: fixture.corePath,
          rolloutPath: fixture.rolloutPath,
          agentId: AGENT_ID,
        },
      });
      t.after(() => worker.terminate());
      worker.once('message', (message) => {
        try {
          assert.equal(message.ok, true, `worker failed: ${message.error || ''}`);
          assert.equal(message.ctmSessionId, OWNER_CTM_ID, 'worker fallback commits the core owner');
          resolve();
        } catch (error) { reject(error); }
      });
      worker.once('error', reject);
    });
  });
});
