'use strict';

// Verifies brain retention prunes age out the right rows in batches (lock-friendly),
// and keep resolved questions. Isolated temp brain DB — never the live database.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');

let dir;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-retention-'));
  try { brain.closeDb(true); } catch {}
  brain.initDb(path.join(dir, 'retain.db'));
  assert.ok(brain.getDbPath().startsWith(dir), `expected isolated DB, got ${brain.getDbPath()}`);
});

after(() => {
  try { brain.closeDb(true); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

function seedQuestions(n, { ageDays, status }) {
  const d = brain.getDb();
  const ins = d.prepare(
    "INSERT INTO pending_questions (id, question_type, question, status, created_at) VALUES (?, 'contradiction', 'q', ?, datetime('now', ?))"
  );
  const txn = d.transaction(() => {
    for (let i = 0; i < n; i += 1) ins.run(`${status}-${ageDays}-${i}`, status, `-${ageDays} days`);
  });
  txn();
}

test('pruneStalePendingQuestions deletes old pending in batches, keeps fresh + resolved', () => {
  const d = brain.getDb();
  d.exec('DELETE FROM pending_questions');
  seedQuestions(700, { ageDays: 45, status: 'pending' });   // stale pending → delete
  seedQuestions(20, { ageDays: 2, status: 'pending' });     // fresh pending → keep
  seedQuestions(5, { ageDays: 90, status: 'answered' });    // old but resolved → keep

  brain.resetWriteLockStats();
  const { deleted } = brain.pruneStalePendingQuestions({ retentionDays: 30, batchSize: 200 });

  assert.equal(deleted, 700, 'all 700 stale pending pruned');
  assert.equal(d.prepare("SELECT COUNT(*) c FROM pending_questions WHERE status='pending'").get().c, 20, 'fresh pending kept');
  assert.equal(d.prepare("SELECT COUNT(*) c FROM pending_questions WHERE status='answered'").get().c, 5, 'resolved kept');

  // Batched: 700 / 200 = multiple discrete DELETE statements = multiple lock acquires.
  const byLabel = Object.fromEntries(brain.getWriteLockStats().topLabelsByHold.map((l) => [l.label, l]));
  assert.ok(byLabel.statement && byLabel.statement.acquires >= 3, 'pruned via batched lock-acquiring DELETEs, not one giant hold');
});

test('log retention prunes by age', () => {
  const d = brain.getDb();
  d.exec('DELETE FROM activity_log');
  const ins = d.prepare("INSERT INTO activity_log (type, title, created_at) VALUES ('t','x', datetime('now', ?))");
  const txn = d.transaction(() => {
    for (let i = 0; i < 120; i += 1) ins.run('-40 days');
    for (let i = 0; i < 10; i += 1) ins.run('-1 days');
  });
  txn();
  const { deleted } = brain.pruneActivityLog({ retentionDays: 30, batchSize: 50 });
  assert.equal(deleted, 120, 'old activity rows pruned');
  assert.equal(d.prepare('SELECT COUNT(*) c FROM activity_log').get().c, 10, 'recent activity kept');
});

test('runBrainRetention returns per-table counts and never throws', async () => {
  const out = await brain.runBrainRetention();
  for (const k of ['pending_questions', 'activity_log', 'skill_executions']) {
    assert.ok(k in out, `${k} reported`);
    assert.equal(typeof out[k] === 'number' || String(out[k]).startsWith('err:'), true);
  }
});

test('runBrainRetention on a writable brain reports numeric counts', async () => {
  const out = await brain.runBrainRetention();
  for (const k of ['pending_questions', 'activity_log', 'skill_executions', 'model_usage_ledger']) {
    assert.equal(typeof out[k], 'number', `${k} should be a number on a writable brain, got ${out[k]}`);
  }
});

// Migration 97: the `initiative_log` and `task_runs`
// retention steps are gone with their tables, and `pruneTaskRuns` — whose only
// subject was the old run/notification ledger — is deleted rather than stubbed.
// The suite that drove it ("pruneTaskRuns deletes old runs + their events +
// orphan events, keeps fresh and running") is deleted with it. Migration 99 goes one
// further: `task_events` itself is retired (brain migration 99) — nothing wrote it
// afterwards — so the retention step list has no entry for it and never will.

// ---- Knowledge graph: superseded knowledge + recall ledger retention ----

const embeddings = require('../embeddings');

function seedKnowledge(id, { status, validToDaysAgo }) {
  brain.getDb().prepare(
    `INSERT INTO knowledge (id, category, subject, predicate, object, first_seen, last_confirmed, status, valid_to)
     VALUES (?, 'work', ?, 'is', 'o', datetime('now'), datetime('now'), ?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now', ?) END)`
  ).run(id, `s-${id}`, status, validToDaysAgo ?? null, `-${validToDaysAgo} days`);
}

test('pruneSupersededKnowledge deletes superseded rows past 90 days with their embedding_map row, keeps the rest', async (t) => {
  const d = brain.getDb();
  brain.setKv('embedding:active_model', 'nomic-embed-text');
  if (!embeddings.createEmbeddingTables()) return t.skip('sqlite-vec unavailable');
  d.exec('DELETE FROM knowledge; DELETE FROM embedding_map');
  seedKnowledge('k-old', { status: 'superseded', validToDaysAgo: 91 });
  seedKnowledge('k-new', { status: 'superseded', validToDaysAgo: 89 });
  seedKnowledge('k-active-old', { status: 'active', validToDaysAgo: 400 });
  seedKnowledge('k-open', { status: 'superseded', validToDaysAgo: undefined });
  for (const id of ['k-old', 'k-new']) embeddings.storeEmbedding(id, 'knowledge', new Array(768).fill(0.01));

  const out = await brain.pruneSupersededKnowledge({ days: 90, batch: 1 }); // batch 1 walks the loop
  assert.deepEqual(out, { deleted: 1 });
  const ids = d.prepare('SELECT id FROM knowledge ORDER BY id').all().map((r) => r.id);
  assert.deepEqual(ids, ['k-active-old', 'k-new', 'k-open']);
  assert.equal(d.prepare("SELECT COUNT(*) c FROM embedding_map WHERE entity_id='k-old'").get().c, 0, 'its embedding_map row is gone');
  assert.equal(d.prepare("SELECT COUNT(*) c FROM embedding_map WHERE entity_id='k-new'").get().c, 1, 'the 89-day row keeps its vector');
});

test('pruneKnowledgeRecall deletes ledger rows past 30 days; runBrainRetention reports both counts', async () => {
  const d = brain.getDb();
  d.exec('DELETE FROM knowledge_recall; DELETE FROM knowledge');
  const ins = d.prepare("INSERT INTO knowledge_recall(knowledge_id, surface, ts) VALUES (?, 'chat', datetime('now', ?))");
  ins.run('old', '-31 days');
  ins.run('new', '-29 days');
  assert.deepEqual(brain.pruneKnowledgeRecall({ days: 30, batch: 1 }), { deleted: 1 });
  assert.deepEqual(d.prepare('SELECT knowledge_id FROM knowledge_recall').all().map((r) => r.knowledge_id), ['new']);

  ins.run('old2', '-45 days');
  seedKnowledge('k-old2', { status: 'superseded', validToDaysAgo: 120 });
  const out = await brain.runBrainRetention();
  assert.equal(out.knowledge_recall, 1);
  assert.equal(out.superseded_knowledge, 1);
});

test('pruneSupersededKnowledge clears pointers at deleted rows: chain A -> B -> C with A, B old and C active', async () => {
  const d = brain.getDb();
  d.exec('DELETE FROM knowledge');
  seedKnowledge('k-c', { status: 'active', validToDaysAgo: undefined });
  seedKnowledge('k-b', { status: 'superseded', validToDaysAgo: 100 });
  seedKnowledge('k-a', { status: 'superseded', validToDaysAgo: 120 });
  d.prepare("UPDATE knowledge SET superseded_by = 'k-c' WHERE id = 'k-b'").run();
  d.prepare("UPDATE knowledge SET superseded_by = 'k-b' WHERE id = 'k-a'").run();
  const out = await brain.pruneSupersededKnowledge({ days: 90, batch: 1 }); // A and B land in different batches
  assert.deepEqual(out, { deleted: 2 });
  assert.deepEqual(d.prepare('SELECT id, status, superseded_by FROM knowledge').all(), [{ id: 'k-c', status: 'active', superseded_by: null }]);
});

test('the knowledge superseded_by FK child check is index-served (retention deletes do not scan the table)', () => {
  const plan = brain.getDb().prepare('EXPLAIN QUERY PLAN SELECT 1 FROM knowledge WHERE superseded_by = ?').all('x');
  assert.match(plan.map((r) => r.detail).join('\n'), /idx_knowledge_superseded_by/);
});

// ---- The job's one-owner-op-per-table sweep deletes exactly what runBrainRetention did ----

// Migration 97: `initiative_log` and `task_runs` left
// this list with their retention steps; `task_events` left it too — no step
// reclaims it any more (nothing writes it) and it has no assertion left to make.
// Migration 99 drops the table itself.
const RETENTION_TABLES = ['pending_questions', 'activity_log', 'skill_executions',
  'knowledge', 'knowledge_recall', 'model_usage_ledger'];

function seedRetentionWorld() {
  const d = brain.getDb();
  d.exec(RETENTION_TABLES.map((t) => `DELETE FROM ${t}`).join(';'));
  const ago = (days) => `-${days} days`;
  const rows = (sql, list) => { const stmt = d.prepare(sql); for (const row of list) stmt.run(...row); };
  rows("INSERT INTO pending_questions (id, question_type, question, status, created_at) VALUES (?, 'contradiction', 'q', ?, datetime('now', ?))",
    [['q-old', 'pending', ago(60)], ['q-fresh', 'pending', ago(1)], ['q-old-answered', 'answered', ago(60)]]);
  rows("INSERT INTO activity_log (type, title, created_at) VALUES ('t', ?, datetime('now', ?))", [['a-old', ago(60)], ['a-fresh', ago(1)]]);
  rows("INSERT INTO skill_executions (id, status, created_at) VALUES (?, 'ok', datetime('now', ?))", [['s-old', ago(60)], ['s-fresh', ago(1)]]);
  seedKnowledge('k-old', { status: 'superseded', validToDaysAgo: 120 });
  seedKnowledge('k-fresh', { status: 'superseded', validToDaysAgo: 5 });
  seedKnowledge('k-active', { status: 'active', validToDaysAgo: undefined });
  rows("INSERT INTO knowledge_recall (knowledge_id, surface, ts) VALUES (?, 'chat', datetime('now', ?))", [['kr-old', ago(60)], ['kr-fresh', ago(1)]]);
  rows("INSERT INTO model_usage_ledger (id, occurred_at) VALUES (?, datetime('now', ?))", [['m-old', ago(200)], ['m-fresh', ago(1)]]);
}

function retentionSnapshot() {
  const d = brain.getDb();
  const idColumn = { activity_log: 'title', knowledge_recall: 'knowledge_id' };
  return Object.fromEntries(RETENTION_TABLES.map((t) => [t, d.prepare(`SELECT ${idColumn[t] || 'id'} AS id FROM ${t} ORDER BY 1`).all().map((r) => r.id)]));
}

test('the retention job body deletes the same rows per table as runBrainRetention, one owner call per table', async () => {
  seedRetentionWorld();
  const oldOut = await brain.runBrainRetention();
  const oldRows = retentionSnapshot();

  seedRetentionWorld();
  const calls = [];
  const jobOut = await brain.brainRetentionJob(async (method, ...args) => { calls.push([method, ...args]); return brain[method](...args); });
  const jobRows = retentionSnapshot();

  assert.deepEqual(jobRows, oldRows, 'identical surviving row set in every table');
  assert.deepEqual(jobOut, oldOut, 'identical per-table result object');
  assert.equal(Object.values(jobOut).some((v) => typeof v === 'string' && v.startsWith('err:')), false, JSON.stringify(jobOut));
  // The sweep really pruned: old rows gone, fresh/kept rows present.
  assert.deepEqual(jobRows.pending_questions, ['q-fresh', 'q-old-answered']);
  assert.deepEqual(jobRows.activity_log, ['a-fresh']);
  assert.deepEqual(jobRows.skill_executions, ['s-fresh']);
  assert.deepEqual(jobRows.knowledge.sort(), ['k-active', 'k-fresh']);
  assert.deepEqual(jobRows.knowledge_recall, ['kr-fresh']);
  assert.deepEqual(jobRows.model_usage_ledger, ['m-fresh']);
  // Exactly one owner call per owner-run table, in the TTL table's order, each a short single-table op.
  assert.deepEqual(calls.map(([method, key]) => [method, key]), [
    'pending_questions', 'activity_log', 'skill_executions',
    'superseded_knowledge', 'knowledge_recall', 'model_usage_ledger',
  ].map((key) => ['runBrainRetentionStep', key]));
});

test('runBrainRetentionStep rejects an unknown table and honours the env TTL', async () => {
  await assert.rejects(() => brain.runBrainRetentionStep('sessions'), /unknown retention step/);
  seedRetentionWorld();
  const saved = process.env.MEMDA_RETAIN_ACTIVITY_DAYS;
  process.env.MEMDA_RETAIN_ACTIVITY_DAYS = '90';
  try {
    assert.equal(await brain.runBrainRetentionStep('activity_log'), 0, '60-day-old row survives a 90-day TTL');
  } finally {
    if (saved === undefined) delete process.env.MEMDA_RETAIN_ACTIVITY_DAYS; else process.env.MEMDA_RETAIN_ACTIVITY_DAYS = saved;
  }
  assert.equal(await brain.runBrainRetentionStep('activity_log'), 1);
});

// A failure's BODY lives in a run-artifact file, not the row
// (storage minimization), so pruning skill_executions rows must also reclaim
// the files they pointed at — otherwise every pruned failure leaks a file forever.
// Driven through the public retention entrypoint: pruneSkillExecutions is deliberately
// not a top-level export (tests/brain-exports-snapshot.test.js pins that).
test('skill_executions retention reclaims the run-artifact files of pruned rows and keeps live ones', async () => {
  const d = brain.getDb();
  const artifacts = require('../lib/run-artifacts');
  d.exec('DELETE FROM skill_executions');

  const { id: skillId } = brain.insertSkill({ name: 'retention-probe-skill', description: 'retention probe' });
  const oldArtifact = artifacts.writeRunArtifact({ kind: 'skill', id: 'old-failure-run', error: 'old failure', output: 'old tail' });
  const keptArtifact = artifacts.writeRunArtifact({ kind: 'skill', id: 'kept-failure-run', error: 'kept failure' });
  assert.ok(fs.existsSync(oldArtifact) && fs.existsSync(keptArtifact), 'both artifacts start on disk');
  // The pruner's min-age guard (default 1 h) protects a file the writer has just
  // created but whose row has not landed yet; age the "old" one past that window
  // so this test exercises the reclaim path rather than the race guard.
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(oldArtifact, twoHoursAgo, twoHoursAgo);

  const insert = d.prepare(
    "INSERT INTO skill_executions (id, skill_id, status, artifact_path, created_at) VALUES (?, ?, 'failure', ?, datetime('now', ?))"
  );
  insert.run('old-failure-exec', skillId, oldArtifact, '-90 days');
  insert.run('kept-failure-exec', skillId, keptArtifact, '-1 days');

  const pruned = await brain.runBrainRetentionStep('skill_executions');

  assert.equal(pruned, 1, 'only the old execution row is pruned');
  assert.equal(fs.existsSync(oldArtifact), false, 'the pruned row\'s artifact is reclaimed');
  assert.equal(fs.existsSync(keptArtifact), true, 'the surviving row\'s artifact stays');
  assert.equal(d.prepare('SELECT COUNT(*) c FROM skill_executions').get().c, 1, 'the fresh row survives');
});
