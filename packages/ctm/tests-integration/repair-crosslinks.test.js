// Tests for scripts/repair-crosslinks.js — validates that the migration:
//   1. Removes agent_sessions whose slug differs from the tab's canonical
//   2. KEEPS agent_sessions whose slug matches OR whose prefix-copy lineage proves --resume
//   3. KEEPS rows with empty slug (backward-compat; don't unlink what we can't verify)
//   4. Resets startup_tasks.agent_session_id when the target is removed
//   5. Recreates standalone ctm_sessions for orphaned agents
//   6. Is idempotent (re-run produces no further changes)

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');

const { repairCrosslinks } = require('../scripts/repair-crosslinks');

// ---------- helpers ----------

function makeDb() {
  const d = new Database(':memory:');
  const ddl = [
    "CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, provider TEXT, project_path TEXT, cwd TEXT, title TEXT, user_renamed INTEGER DEFAULT 0, starred INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT)",
    "CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT DEFAULT 'claude', project_path TEXT DEFAULT '', jsonl_path TEXT DEFAULT '', first_message TEXT DEFAULT '', file_size INTEGER DEFAULT 0, modified_at TEXT DEFAULT '', hostname TEXT DEFAULT '', model TEXT DEFAULT '', git_branch TEXT DEFAULT '', user_msg_count INTEGER DEFAULT 0, slug TEXT DEFAULT '', created_at TEXT, updated_at TEXT)",
    "CREATE TABLE startup_tasks (ctm_session_id TEXT PRIMARY KEY, agent_session_id TEXT, args TEXT DEFAULT '[]', cwd TEXT DEFAULT '', created_at TEXT)",
  ];
  for (const stmt of ddl) d.prepare(stmt).run();
  return d;
}

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-repair-')); }

function writeJsonl(dir, name, rows) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return p;
}

function userRow({ sessionId, slug, parentUuid = null }) {
  return { parentUuid, isSidechain: false, userType: 'external', cwd: '/repo', sessionId, slug, type: 'user',
    message: { role: 'user', content: 'hi' }, uuid: 'u-' + sessionId.slice(0, 4), timestamp: '2026-04-23T20:00:00Z' };
}

function insertCtm(d, id) {
  d.prepare("INSERT INTO ctm_sessions (id, created_at) VALUES (?, datetime('now'))").run(id);
}
function insertAgent(d, { agentId, ctmId, slug, createdAt = '2026-04-01', jsonlPath = '' }) {
  d.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, slug, jsonl_path, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(agentId, ctmId, slug, jsonlPath, createdAt);
}
function insertStartup(d, { ctmId, agentId }) {
  d.prepare("INSERT INTO startup_tasks (ctm_session_id, agent_session_id, args, cwd, created_at) VALUES (?, ?, '[]', '/repo', datetime('now'))")
    .run(ctmId, agentId);
}

// ---------- tests ----------

test('repairCrosslinks — removes cross-linked agents with different slugs', () => {
  const d = makeDb();
  insertCtm(d, 'tab-a');
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'good-slug', createdAt: '2026-04-01' });
  insertAgent(d, { agentId: 'crosslink-1', ctmId: 'tab-a', slug: 'wrong-slug', createdAt: '2026-04-02' });
  insertAgent(d, { agentId: 'crosslink-2', ctmId: 'tab-a', slug: 'another-wrong-slug', createdAt: '2026-04-03' });

  const r = repairCrosslinks(d);
  assert.strictEqual(r.removed, 2);
  assert.strictEqual(r.kept, 1);
  const remaining = d.prepare('SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = ?').all('tab-a');
  assert.deepStrictEqual(remaining.map((row) => row.agent_session_id), ['tab-a']);
});

test('repairCrosslinks — KEEPS agents whose slug matches canonical', () => {
  const d = makeDb();
  insertCtm(d, 'tab-a');
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'shared-slug', createdAt: '2026-04-01' });
  insertAgent(d, { agentId: 'continuation', ctmId: 'tab-a', slug: 'shared-slug', createdAt: '2026-04-02' });

  const r = repairCrosslinks(d);
  assert.strictEqual(r.removed, 0);
  assert.strictEqual(r.kept, 2);
});

test('repairCrosslinks — KEEPS agents via prefix-copy lineage even if slug differs', () => {
  const d = makeDb();
  const dir = tmpDir();
  insertCtm(d, 'tab-a');
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'original' });
  // Continuation has the original as a prefix-copy sessionId.
  const childPath = writeJsonl(dir, 'child.jsonl', [
    userRow({ sessionId: 'tab-a', slug: 'drifted' }),
    userRow({ sessionId: 'child', slug: 'drifted' }),
  ]);
  insertAgent(d, { agentId: 'child', ctmId: 'tab-a', slug: 'drifted', jsonlPath: childPath });

  const r = repairCrosslinks(d);
  assert.strictEqual(r.removed, 0, 'should keep prefix-copy descendants');
  assert.strictEqual(r.kept, 2);
});

test('repairCrosslinks — KEEPS agents with empty slug (backward-compat, no file)', () => {
  const d = makeDb();
  insertCtm(d, 'tab-a');
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'canonical' });
  // Old row, slug never backfilled because file is gone.
  insertAgent(d, { agentId: 'old-row', ctmId: 'tab-a', slug: '', jsonlPath: '/gone/missing.jsonl' });

  const r = repairCrosslinks(d);
  assert.strictEqual(r.removed, 0);
  assert.strictEqual(r.kept, 2);
});

test('repairCrosslinks — backfills slug from JSONL when empty, then acts on mismatch', () => {
  const d = makeDb();
  const dir = tmpDir();
  insertCtm(d, 'tab-a');
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'canonical' });
  // Empty-slug row but JSONL exists with a wrong slug.
  const crossPath = writeJsonl(dir, 'cross.jsonl', [userRow({ sessionId: 'cross', slug: 'not-canonical' })]);
  insertAgent(d, { agentId: 'cross', ctmId: 'tab-a', slug: '', jsonlPath: crossPath });

  const r = repairCrosslinks(d);
  assert.strictEqual(r.removed, 1);
  // And the backfill should have persisted to the deleted row's sibling orphan.
  const orphan = d.prepare('SELECT slug FROM agent_sessions WHERE agent_session_id = ?').get('cross');
  // Row should have been deleted under tab-a but recreated as standalone.
  assert.ok(orphan, 'orphan agent should be recreated as standalone');
  assert.strictEqual(orphan.slug, 'not-canonical');
});

test('repairCrosslinks — resets startup_tasks when target is removed', () => {
  const d = makeDb();
  insertCtm(d, 'tab-a');
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'good' });
  insertAgent(d, { agentId: 'bad', ctmId: 'tab-a', slug: 'wrong' });
  insertStartup(d, { ctmId: 'tab-a', agentId: 'bad' });

  const r = repairCrosslinks(d);
  assert.strictEqual(r.removed, 1);
  assert.strictEqual(r.startupResets, 1);
  const st = d.prepare('SELECT agent_session_id FROM startup_tasks WHERE ctm_session_id = ?').get('tab-a');
  assert.strictEqual(st.agent_session_id, 'tab-a', 'startup should reset to self-ref');
});

test('repairCrosslinks — startup reset picks another canonical-slug row when no self-ref exists', () => {
  const d = makeDb();
  insertCtm(d, 'tab-a');
  // No self-ref. Two rows, one canonical, one cross.
  insertAgent(d, { agentId: 'canonical-row', ctmId: 'tab-a', slug: 'canon', createdAt: '2026-04-01' });
  insertAgent(d, { agentId: 'bad', ctmId: 'tab-a', slug: 'cross', createdAt: '2026-04-02' });
  insertStartup(d, { ctmId: 'tab-a', agentId: 'bad' });

  const r = repairCrosslinks(d);
  assert.strictEqual(r.removed, 1);
  const st = d.prepare('SELECT agent_session_id FROM startup_tasks WHERE ctm_session_id = ?').get('tab-a');
  assert.strictEqual(st.agent_session_id, 'canonical-row');
});

test('repairCrosslinks — recreates standalone ctm for orphaned agent', () => {
  const d = makeDb();
  const dir = tmpDir();
  insertCtm(d, 'tab-a');
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'good' });
  const badPath = writeJsonl(dir, 'bad.jsonl', [userRow({ sessionId: 'bad', slug: 'wrong' })]);
  insertAgent(d, { agentId: 'bad', ctmId: 'tab-a', slug: 'wrong', jsonlPath: badPath });

  repairCrosslinks(d);
  const standaloneCtm = d.prepare('SELECT id FROM ctm_sessions WHERE id = ?').get('bad');
  assert.ok(standaloneCtm, 'bad should have a standalone ctm row now');
  const standaloneAgent = d.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get('bad');
  assert.strictEqual(standaloneAgent.ctm_session_id, 'bad', 'bad agent should now point to its own ctm row');
});

test('repairCrosslinks — idempotent (re-run is a no-op)', () => {
  const d = makeDb();
  insertCtm(d, 'tab-a');
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'good' });
  insertAgent(d, { agentId: 'bad', ctmId: 'tab-a', slug: 'wrong' });

  const first = repairCrosslinks(d);
  assert.strictEqual(first.removed, 1);
  // After repair, tab-a has 1 row and bad is its own standalone — neither has
  // >1 agents, so the repair's outer query returns no rows on re-run.
  const second = repairCrosslinks(d);
  assert.strictEqual(second.removed, 0);
  assert.strictEqual(second.repairs.length, 0);
  // State persists: tab-a has only its self-ref; bad exists as a standalone.
  const tabARows = d.prepare('SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = ?').all('tab-a');
  assert.deepStrictEqual(tabARows.map((r) => r.agent_session_id), ['tab-a']);
});

test('repairCrosslinks — dry run reports but does not mutate', () => {
  const d = makeDb();
  insertCtm(d, 'tab-a');
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'good' });
  insertAgent(d, { agentId: 'bad', ctmId: 'tab-a', slug: 'wrong' });

  const r = repairCrosslinks(d, { dryRun: true });
  assert.strictEqual(r.removed, 1);
  assert.strictEqual(r.repairs.length, 1);
  const still = d.prepare('SELECT COUNT(*) AS n FROM agent_sessions WHERE ctm_session_id = ?').get('tab-a');
  assert.strictEqual(still.n, 2, 'dry run must not delete');
});

test('repairCrosslinks — skips tabs whose canonical slug is unknown', () => {
  const d = makeDb();
  insertCtm(d, 'tab-a');
  // Both rows empty slug, no file — can't determine canonical.
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: '' });
  insertAgent(d, { agentId: 'other', ctmId: 'tab-a', slug: '' });

  const r = repairCrosslinks(d);
  assert.strictEqual(r.removed, 0);
});
