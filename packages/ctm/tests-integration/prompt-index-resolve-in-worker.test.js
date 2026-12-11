'use strict';

// Integration: the read-pool worker resolves the prompt-index inputs in-worker
// (payload.resolveInputs) and produces output IDENTICAL to the legacy path where main
// resolves the inputs and passes them in. Exercises the real worker round-trip
// (workers/read-pool-worker.js computeUserPromptIndex op) — the off-main move that kills the
// apiSessionPrompts restore-storm freeze. Isolated temp DB — never the live database.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createReadPoolClient } = require('../lib/read-pool-client');
const promptInputs = require('../lib/prompt-index-inputs');
const { commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');
const tempDb = require('../tests/helpers/temp-db');

// resolvePromptIndexInputs() reads ctm_sessions/agent_sessions from core. V23
// retires legacy exclusions, so the current resolver returns an empty list.
// The real worker path (resolveInputs: true) routes each internally via its own
// flip-aware handle (_readonlyRoutedDb); the "legacy" comparison path here calls
// the same function directly on main and must do the same routing, or its
// agent_sessions lookups silently come back empty once the split has flipped
// (invariant: route anything table-shaped through dbFor).
const ROUTE_TABLE_RE = /\b(?:FROM|JOIN|INTO|UPDATE)\s+["'`[]?([A-Za-z_][A-Za-z0-9_]*)/i;
function liveRoutedDb() {
  return {
    prepare(sql) {
      const m = ROUTE_TABLE_RE.exec(String(sql || ''));
      return (m ? db.dbFor(m[1]) : db.getDb()).prepare(sql);
    },
  };
}

let dir;
let dbPath;
let db;
let pool;
const SID = 'int-codex'; // a codex session so filterCodexSynthetic resolution is exercised
const AGENT = 'agent-int-codex';

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolve-in-worker-'));
  process.env.CTM_DATA_DIR = dir;
  db = require('../db');
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  dbPath = db.getDbPath();
  const d = db.getDb();

  db.dbFor('ctm_sessions').prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(SID);
  db.dbFor('agent_sessions').prepare(
    `INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, file_size, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(AGENT, SID, 'codex', `${dir}/c.jsonl`, 10, '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z');

  const rows = [
    ['user', 'first prompt', '2026-06-02T10:00:00Z'], ['assistant', 'answer', '2026-06-02T10:00:01Z'],
    ['user', 'second prompt', '2026-06-02T10:00:02Z'], ['user', 'excluded prompt', '2026-06-02T10:00:03Z'],
  ].map(([role, text, timestamp], index) => ({
    role, text, timestamp, uuid: `prompt-${index}`,
    // The adapter reads provenance off the message; these fixtures are
    // authored prompts, so a user row is the human's.
    provenance: role === 'user' ? 'human' : '',
  }));
  commitConversationBatchV2(d, {
    items: messagesToDurableItems(rows, { provider: 'codex', canonicalSessionId: SID, sourceId: SID }),
    cursor: { sourceId: SID, provider: 'codex', sourceFingerprint: 'fixture', byteOffset: rows.length, sourceSize: rows.length, parserVersion: 1 },
  });

  pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10000 });
  await pool.start();
});

after(async () => {
  try { if (pool) await pool.close(); } catch {}
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

test('worker resolveInputs path == main-resolved-inputs path (identical messages)', async () => {
  // Legacy path: main resolves the 3 inputs and passes them in.
  const inputs = promptInputs.resolvePromptIndexInputs(liveRoutedDb(), SID);
  const viaMainInputs = await pool.request('computeUserPromptIndex', {
    dbPath,
    sourceIds: inputs.sourceIds,
    exclusionRows: inputs.exclusionRows,
    filterCodexSynthetic: inputs.filterCodexSynthetic,
  });

  // New path: the worker resolves the inputs itself.
  const viaWorkerResolve = await pool.request('computeUserPromptIndex', {
    dbPath,
    sessionId: SID,
    resolveInputs: true,
  });

  assert.deepEqual(viaWorkerResolve.messages, viaMainInputs.messages, 'message lists must match exactly');
  assert.deepEqual(viaWorkerResolve.summary, viaMainInputs.summary, 'summaries must match exactly');
});

test('worker echoes the resolved sourceIds back (main needs them for the stream-tail merge)', async () => {
  const res = await pool.request('computeUserPromptIndex', { dbPath, sessionId: SID, resolveInputs: true });
  assert.ok(Array.isArray(res._resolvedSourceIds), '_resolvedSourceIds present');
  assert.ok(res._resolvedSourceIds.includes(AGENT) || res._resolvedSourceIds.includes(SID), 'resolved sourceIds cover the session');
});

test('worker-resolved v2 inputs preserve all durable user prompts', async () => {
  const res = await pool.request('computeUserPromptIndex', { dbPath, sessionId: SID, resolveInputs: true });
  const texts = (res.messages || []).map((m) => m.text);
  assert.deepEqual(texts, ['first prompt', 'second prompt', 'excluded prompt']);
});
