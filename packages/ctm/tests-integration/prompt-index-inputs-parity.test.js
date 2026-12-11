'use strict';

// Parity + correctness for lib/prompt-index-inputs.js — the single source of truth that the
// read-pool worker uses to resolve the 3 prompt-index inputs (sourceIds / exclusionRows /
// filterCodexSynthetic) OFF the main loop. Pins:
//   (1) the resolved inputs are what we expect across plain / agent-id / codex(provider) /
//       codex(jsonl path) / multi-source / empty cases, and
//   (2) a READ-ONLY connection (what the worker opens) yields byte-identical output to the live
//       connection — so moving the resolution off-thread cannot change the answer.
// Isolated temp DB — never the live database.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { resolveTableDbPath } = require('../lib/domain-db-paths');
const inputs = require('../lib/prompt-index-inputs');
const tempDb = require('../tests/helpers/temp-db');

// Under the split, ctm_sessions/agent_sessions are core tables. The test handle
// routes those reads exactly like the production read-pool handle; v23 exclusion
// lookup is intentionally empty because its legacy table is retired.
// This is the same per-statement routing pattern, built from dbFor()/
// resolveTableDbPath() (dbFor for anything table-shaped).
const ROUTE_TABLE_RE = /\b(?:FROM|JOIN|INTO|UPDATE)\s+["'`[]?([A-Za-z_][A-Za-z0-9_]*)/i;
function tableFromSql(sql) {
  const m = ROUTE_TABLE_RE.exec(String(sql || ''));
  return m ? m[1] : null;
}
function liveRoutedDb() {
  return {
    prepare(sql) {
      const table = tableFromSql(sql);
      return (table ? db.dbFor(table) : db.getDb()).prepare(sql);
    },
  };
}
function readonlyRoutedDb(basePath) {
  const Database = loadSqliteDriver({ source: 'test' });
  const base = new Database(basePath, { readonly: true, fileMustExist: true });
  const cache = new Map([[basePath, base]]);
  const handleFor = (table) => {
    const p = table ? resolveTableDbPath(table, basePath) : basePath;
    if (!cache.has(p)) cache.set(p, new Database(p, { readonly: true, fileMustExist: true }));
    return cache.get(p);
  };
  return {
    prepare(sql) { return handleFor(tableFromSql(sql)).prepare(sql); },
    close() { for (const h of cache.values()) { try { h.close(); } catch {} } },
  };
}

let dir;
let db;
let ro; // read-only connection mirroring the worker

// Sessions:
//   CLAUDE_CTM  — ctm session with one claude agent
//   CODEX_CTM   — ctm session whose agent provider='codex'
//   CODEXPATH_CTM — ctm session whose agent jsonl_path is under /.codex/sessions/ (no provider)
//   MULTI_CTM   — ctm session with two agent rows (multi-source)
const CLAUDE_CTM = 'ctm-claude';
const CLAUDE_AGENT = 'agent-claude-1';
const CODEX_CTM = 'ctm-codex';
const CODEX_AGENT = 'agent-codex-1';
const CODEXPATH_CTM = 'ctm-codexpath';
const CODEXPATH_AGENT = 'agent-codexpath-1';
const MULTI_CTM = 'ctm-multi';
const MULTI_AGENT_A = 'agent-multi-a';
const MULTI_AGENT_B = 'agent-multi-b';

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-prompt-inputs-'));
  process.env.CTM_DATA_DIR = dir;
  db = require('../db');
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(dir), `expected isolated DB, got ${db.getDbPath()}`);
  const d = db.getDb();

  const insCtm = db.dbFor('ctm_sessions').prepare('INSERT INTO ctm_sessions (id) VALUES (?)');
  for (const id of [CLAUDE_CTM, CODEX_CTM, CODEXPATH_CTM, MULTI_CTM]) insCtm.run(id);

  const insAgent = db.dbFor('agent_sessions').prepare(
    `INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, file_size, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  insAgent.run(CLAUDE_AGENT, CLAUDE_CTM, 'claude', '/Users/example-x/.claude/projects/p/a.jsonl', 10, '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z');
  insAgent.run(CODEX_AGENT, CODEX_CTM, 'codex', '/Users/example-x/whatever/c.jsonl', 10, '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z');
  // provider intentionally NOT 'codex' — codex-ness must be detected from the rollout path.
  insAgent.run(CODEXPATH_AGENT, CODEXPATH_CTM, 'unknown', `${dir}/.codex/sessions/rollout.jsonl`, 10, '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z');
  insAgent.run(MULTI_AGENT_A, MULTI_CTM, 'claude', '/Users/example-x/.claude/projects/p/m-a.jsonl', 10, '2026-06-01T00:00:00Z', '2026-06-01T00:00:01Z');
  insAgent.run(MULTI_AGENT_B, MULTI_CTM, 'claude', '/Users/example-x/.claude/projects/p/m-b.jsonl', 10, '2026-06-01T00:00:02Z', '2026-06-01T00:00:03Z');

  ro = readonlyRoutedDb(db.getDbPath());
});

after(() => {
  try { ro && ro.close(); } catch {}
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

test('claude session: sourceIds include the agent id + ctm fallback, codex=false', () => {
  const r = inputs.resolvePromptIndexInputs(liveRoutedDb(),CLAUDE_CTM);
  assert.ok(r.sourceIds.includes(CLAUDE_AGENT), 'agent id present');
  assert.ok(r.sourceIds.includes(CLAUDE_CTM), 'ctm fallback present');
  assert.equal(r.filterCodexSynthetic, false);
  assert.deepEqual(r.exclusionRows, [], 'v23 retired the legacy exclusion table');
});

test('codex session (provider=codex): filterCodexSynthetic=true', () => {
  assert.equal(inputs.resolvePromptIndexInputs(liveRoutedDb(),CODEX_CTM).filterCodexSynthetic, true);
});

test('codex session (rollout jsonl path, no provider tag): filterCodexSynthetic=true', () => {
  assert.equal(inputs.resolvePromptIndexInputs(liveRoutedDb(),CODEXPATH_CTM).filterCodexSynthetic, true);
});

test('multi-source session: sourceIds include both agent ids', () => {
  const r = inputs.resolvePromptIndexInputs(liveRoutedDb(),MULTI_CTM);
  assert.ok(r.sourceIds.includes(MULTI_AGENT_A) && r.sourceIds.includes(MULTI_AGENT_B), 'both agent ids present');
});

test('resolve by agent id maps back to the owner ctm for codex detection', () => {
  // Asking with the agent id should resolve the owner and find the same codex-ness.
  assert.equal(inputs.resolvePromptIndexInputs(liveRoutedDb(),CODEX_AGENT).filterCodexSynthetic, true);
  assert.deepEqual(inputs.resolvePromptIndexInputs(liveRoutedDb(),CLAUDE_AGENT).exclusionRows, []);
});

test('unknown id: sourceIds=[id], no exclusions, codex=false', () => {
  const r = inputs.resolvePromptIndexInputs(liveRoutedDb(),'does-not-exist');
  assert.deepEqual(r.sourceIds, ['does-not-exist']);
  assert.deepEqual(r.exclusionRows, []);
  assert.equal(r.filterCodexSynthetic, false);
});

test('read-only connection yields IDENTICAL inputs to the live connection (off-thread parity)', () => {
  for (const sid of [CLAUDE_CTM, CODEX_CTM, CODEXPATH_CTM, MULTI_CTM, CLAUDE_AGENT, 'does-not-exist']) {
    const live = inputs.resolvePromptIndexInputs(liveRoutedDb(),sid);
    const offthread = inputs.resolvePromptIndexInputs(ro, sid);
    assert.deepEqual(offthread, live, `parity mismatch for ${sid}`);
  }
});
