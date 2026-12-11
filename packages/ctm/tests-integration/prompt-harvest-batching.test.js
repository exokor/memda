'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tempDb = require('../tests/helpers/temp-db');

let tmp;
let previousHome;
let previousDataDir;
let previousMemdaSessionsDir;
let previousDisableDesktop;
let db;
let harvest;

function jsonlMessage(text, timestamp) {
  return JSON.stringify({
    type: 'user',
    timestamp,
    cwd: '/tmp/project',
    message: { role: 'user', content: text },
  }) + '\n';
}

function sessionId(index) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-harvest-batch-')));
  previousHome = process.env.HOME;
  previousDataDir = process.env.CTM_DATA_DIR;
  previousMemdaSessionsDir = process.env.MEMDA_SESSIONS_DIR;
  previousDisableDesktop = process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS;
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_SESSIONS_DIR = path.join(tmp, 'empty-memda-sessions');
  process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS = '1';

  const projectDir = path.join(tmp, '.claude', 'projects', '-tmp-project');
  fs.mkdirSync(process.env.MEMDA_SESSIONS_DIR, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  for (let i = 1; i <= 5; i++) {
    fs.writeFileSync(
      path.join(projectDir, `${sessionId(i)}.jsonl`),
      jsonlMessage(`message ${i}`, `2026-05-05T10:00:0${i}Z`)
    );
  }

  db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  harvest = require('../prompt-harvest');
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = previousDataDir;
  if (previousMemdaSessionsDir === undefined) delete process.env.MEMDA_SESSIONS_DIR;
  else process.env.MEMDA_SESSIONS_DIR = previousMemdaSessionsDir;
  if (previousDisableDesktop === undefined) delete process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS;
  else process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS = previousDisableDesktop;
});

describe('prompt harvest batching', () => {
  it('bounds incremental harvest files per run and advances a cursor', async () => {
    const first = await harvest.runHarvest({ scope: 'incremental', maxFiles: 2 });
    assert.strictEqual(first.filesScanned, 2);
    assert.strictEqual(first.eligibleFiles, 5);
    assert.strictEqual(first.partial, true);
    assert.strictEqual(first.nextCursor, 2);
    assert.strictEqual(first.lifecycle.skipped, true);
    assert.strictEqual(first.lifecycle.reason, 'partial_harvest_batch');
    assert.strictEqual(db.getSetting('prompt_harvest_incremental_cursor', null), 2);
    assert.strictEqual(harvest.getHarvestState().last_scan_at, null);

    const second = await harvest.runHarvest({ scope: 'incremental', maxFiles: 2 });
    assert.strictEqual(second.filesScanned, 2);
    assert.strictEqual(second.partial, true);
    assert.strictEqual(second.nextCursor, 4);
    assert.strictEqual(second.lifecycle.skipped, true);
    assert.strictEqual(second.lifecycle.reason, 'partial_harvest_batch');
    assert.strictEqual(db.getSetting('prompt_harvest_incremental_cursor', null), 4);

    const third = await harvest.runHarvest({ scope: 'incremental', maxFiles: 2 });
    assert.strictEqual(third.filesScanned, 1);
    assert.strictEqual(third.partial, false);
    assert.strictEqual(third.nextCursor, 0);
    assert.notStrictEqual(third.lifecycle.skipped, true);
    assert.strictEqual(db.getSetting('prompt_harvest_incremental_cursor', null), 0);
    assert.ok(harvest.getHarvestState().last_scan_at, 'watermark should advance after the final batch');

    const count = db.dbFor('prompt_executions').prepare('SELECT COUNT(*) AS n FROM prompt_executions').get().n;
    assert.strictEqual(count, 5);
  });

  it('skips lifecycle refresh when no harvest changes are due', async () => {
    db.dbFor('harvest_state').prepare(
      "UPDATE harvest_state SET last_lifecycle_refresh_at = ? WHERE id = 1"
    ).run(new Date().toISOString().replace('T', ' ').replace('Z', ''));

    const result = await harvest.runHarvest({ scope: 'incremental', maxFiles: 2 });
    assert.strictEqual(result.filesScanned, 0);
    assert.strictEqual(result.messagesHarvested, 0);
    assert.strictEqual(result.lifecycle.skipped, true);
    assert.strictEqual(result.lifecycle.reason, 'not_due');
  });

  it('harvests a large session in bounded per-message batches without dropping or duplicating rows', async () => {
    // Force many small transactions so a single large session can't hold the db-owner
    // write lock for long (a long-held write lock freezes the main loop → false MCP-not-ready).
    const prevBatch = process.env.CTM_HARVEST_MSG_BATCH;
    process.env.CTM_HARVEST_MSG_BATCH = '50';
    try {
      const sid = sessionId(99);
      const N = 423; // not a multiple of the batch size → exercises the final partial batch
      let jsonl = '';
      for (let i = 0; i < N; i++) {
        jsonl += jsonlMessage(`big-session line ${i}`, `2026-05-06T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`);
      }
      const fp = path.join(tmp, '.claude', 'projects', '-tmp-project', `${sid}.jsonl`);
      fs.writeFileSync(fp, jsonl);

      const count = await harvest.harvestSession(fp, '/tmp/project');
      assert.strictEqual(count, N, 'all messages harvested across batches');

      const rows = db.dbFor('prompt_executions').prepare('SELECT COUNT(*) AS n FROM prompt_executions WHERE session_id = ?').get(sid).n;
      assert.strictEqual(rows, N, 'every message row is persisted');

      // Re-harvest must not duplicate rows (INSERT OR IGNORE) regardless of batching.
      await harvest.harvestSession(fp, '/tmp/project');
      const rows2 = db.dbFor('prompt_executions').prepare('SELECT COUNT(*) AS n FROM prompt_executions WHERE session_id = ?').get(sid).n;
      assert.strictEqual(rows2, N, 're-harvest is idempotent (no duplicates)');
    } finally {
      if (prevBatch === undefined) delete process.env.CTM_HARVEST_MSG_BATCH;
      else process.env.CTM_HARVEST_MSG_BATCH = prevBatch;
    }
  });
});
