'use strict';
const S = require('../state');
const makeDb = require('../parts/01-make-db');
const assert = require('node:assert/strict');
const fs = require('node:fs');



// Usage-ledger store tests: schema via the migration runner, the keep-max
// upsert, rollup consistency, atomic facts+checkpoint,
// backfill-run helpers, prompt purge, and the work counters (prepares,
// statement runs and transactions per upsertBatch; no wall-clock bound).
//
// The database lives under os.tmpdir() (hygiene rule H-7: no in-tree writes) and
// is closed + removed in after().

{ const __split_t = require('node:test'); S.test = __split_t.test; S.after = __split_t.after; }





{ const __split_t = require('../../../lib/usage-ledger/store'); S.openUsageLedger = __split_t.openUsageLedger; }
{ const __split_t = require('../../../lib/usage-ledger/schema'); S.USAGE_LEDGER_SCHEMA_VERSION = __split_t.USAGE_LEDGER_SCHEMA_VERSION; }

S.TMP_DIRS = [];
S.STORES = [];

S.after(() => {
  for (const store of S.STORES) {
    try {
      store.close();
    } catch {
      /* expected: a test may already have closed it to prove re-open behaviour */
    }
  }
  for (const dir of S.TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

S.FILE = { source_path: '/tmp/x/s1.jsonl', provider: 'claude', session_id: 's1', agent_id: '' };

S.test('fresh open creates every table at the current schema version; re-open is a no-op', () => {
  const dbPath = makeDb.makeDbPath();
  const store = makeDb.open(dbPath);

  const tables = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name);
  for (const name of [
    'usage_files', 'usage_calls', 'usage_prompts', 'usage_spawns', 'usage_agents',
    'usage_rollup', 'usage_session_reported', 'usage_backfill_runs', 'usage_backfill_queue',
  ]) {
    assert.ok(tables.includes(name), `missing table ${name}`);
  }
  assert.equal(store.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);

  // Re-opening the same file must not re-run DDL (or throw).
  store.close();
  const second = S.openUsageLedger(dbPath);
  S.STORES.push(second);
  assert.equal(second.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);
  const tablesAfter = second.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name);
  assert.deepEqual(tablesAfter, tables);
});

// Schema v2 = the usage_calls_source_file index. The reset path
// (`DELETE FROM usage_calls WHERE source_file_id = ?`) was a full table scan of the
// ~850k-row dev ledger; the index turns it into a lookup.
S.test('a fresh ledger carries the source_file index, and the DELETE plan uses it', () => {
  const store = makeDb.open(makeDb.makeDbPath());

  assert.equal(S.USAGE_LEDGER_SCHEMA_VERSION, 9, 'the module advertises the current schema version');
  assert.equal(store.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);

  const indexes = store.db.prepare('PRAGMA index_list(usage_calls)').all().map((r) => r.name);
  assert.ok(
    indexes.includes('usage_calls_source_file'),
    `index_list(usage_calls) includes usage_calls_source_file (saw ${indexes.join(', ')})`,
  );

  const plan = store.db
    .prepare('EXPLAIN QUERY PLAN DELETE FROM usage_calls WHERE source_file_id = 1')
    .all()
    .map((r) => r.detail)
    .join('\n');
  assert.match(plan, /usage_calls_source_file/, `the DELETE plan uses the source_file index:\n${plan}`);

  // The same source-scoped shape exists on the derived metadata. A reset deletes and
  // re-reads these per file, so each one is either an index lookup or a whole-table scan per file.
  // The mechanism (the plan), never wall-clock timing, is what is asserted.
  for (const table of ['usage_prompts', 'usage_spawns', 'usage_session_reported', 'usage_prompt_aliases']) {
    const indexName = `${table}_source_file`;
    const tableIndexes = store.db.prepare(`PRAGMA index_list(${table})`).all().map((r) => r.name);
    assert.ok(tableIndexes.includes(indexName), `index_list(${table}) includes ${indexName} (saw ${tableIndexes.join(', ')})`);
    const deletePlan = store.db
      .prepare(`EXPLAIN QUERY PLAN DELETE FROM ${table} WHERE source_file_id = 1`)
      .all()
      .map((r) => r.detail)
      .join('\n');
    assert.match(deletePlan, new RegExp(indexName), `the DELETE plan for ${table} uses ${indexName}:\n${deletePlan}`);
  }

  // The legacy-redaction promotion is a lookup by source AND preview, not a scan.
  const promotionPlan = store.db
    .prepare("EXPLAIN QUERY PLAN SELECT session_id, prompt_id FROM usage_prompts WHERE source_file_id = 1 AND preview IS NULL")
    .all()
    .map((r) => r.detail)
    .join('\n');
  assert.match(promotionPlan, /usage_prompts_source_file/, `the promotion plan uses the index:\n${promotionPlan}`);
});

S.test('a v1 file is upgraded to the current version with the index, and existing facts survive', () => {
  const dbPath = makeDb.makeDbPath();

  // Build a genuine v1 file: the v1 DDL is exactly the current v1 table set (no v2
  // index), so open at v2, drop the v2 index and stamp user_version back to 1.
  // (Tests are excluded from the DDL-outside-runner lint, so the DROP INDEX is fine.)
  const first = makeDb.open(dbPath);
  first.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k1', output: 5, output_final: 1 })],
    checkpoint: { read_offset: 10, size_seen: 10, parser_version: 1 },
  });
  first.db.exec('DROP INDEX usage_calls_source_file');
  // An honest v1 file: neither the v2 index nor the v3 columns exist yet.
  makeDb.stripV3(first.db);
  first.db.pragma('user_version = 1');
  assert.equal(
    first.db.prepare('PRAGMA index_list(usage_calls)').all().map((r) => r.name).includes('usage_calls_source_file'),
    false,
    'the fixture really is at v1 (no index)',
  );
  first.close();

  // Re-open: user_version 1 is NOT fresh, so the runner walks migration 2 (not the
  // fresh baseline) and applies createV2 on top of the existing v1 tables.
  const store = S.openUsageLedger(dbPath);
  S.STORES.push(store);
  assert.equal(
    store.db.pragma('user_version', { simple: true }),
    S.USAGE_LEDGER_SCHEMA_VERSION,
    'the file is stamped at the current version',
  );
  const indexes = store.db.prepare('PRAGMA index_list(usage_calls)').all().map((r) => r.name);
  assert.ok(indexes.includes('usage_calls_source_file'), 'migration 2 created the index');

  // A pure-DDL step leaves the v1 facts untouched.
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 1);
  assert.equal(store.getFile(S.FILE.source_path).read_offset, 10);
});

S.test('re-upserting the same batch is idempotent; only a larger output updates a call', () => {
  const store = makeDb.open(makeDb.makeDbPath());

  const batch = {
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k1', output: 5, output_final: 0 })],
    checkpoint: { read_offset: 100, size_seen: 100, parser_version: 1 },
  };
  const first = store.upsertBatch(batch);
  assert.equal(first.callsWritten, 1);

  const dumpCalls = () => JSON.stringify(store.db.prepare('SELECT * FROM usage_calls ORDER BY call_key').all());
  const dumpRollup = () => JSON.stringify(store.db.prepare('SELECT * FROM usage_rollup ORDER BY 1,2,3,4').all());

  const afterFirst = { calls: dumpCalls(), rollup: dumpRollup() };

  // Same batch again: nothing changes.
  const again = store.upsertBatch(batch);
  assert.equal(again.callsWritten, 0, 'a byte-identical re-upsert writes 0 rows');
  assert.equal(dumpCalls(), afterFirst.calls);
  assert.equal(dumpRollup(), afterFirst.rollup);

  // Larger output: the row updates.
  const bigger = store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k1', output: 9, output_final: 1 })],
    checkpoint: { read_offset: 200, size_seen: 200, parser_version: 1 },
  });
  assert.equal(bigger.callsWritten, 1);
  const row = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k1'").get();
  assert.equal(row.output, 9);
  assert.equal(row.output_final, 1);

  // Smaller output: the keep-max WHERE clause refuses the update.
  const smaller = store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k1', output: 3, output_final: 1 })],
    checkpoint: { read_offset: 300, size_seen: 300, parser_version: 1 },
  });
  assert.equal(smaller.callsWritten, 0);
  const unchanged = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k1'").get();
  assert.equal(unchanged.output, 9);
});

S.test('the stored rollup equals a fresh GROUP BY, and a subagent call resolves its prompt through its spawn', () => {
  const store = makeDb.open(makeDb.makeDbPath());

  // Session s1: two main calls, the Agent spawn T, and the subagent's agent row
  // whose parent_tool_use_id is T.
  store.upsertBatch({
    file: S.FILE,
    calls: [
      makeDb.call({ call_key: 'k1', session_id: 's1', prompt_id: 'pX', output: 10, ts: 1000 }),
      makeDb.call({ call_key: 'k2', session_id: 's1', prompt_id: 'pY', output: 20, ts: 2000, model: 'claude-sonnet-4-5' }),
    ],
    spawns: [{ session_id: 's1', tool_use_id: 'T', prompt_id: 'pX' }],
    agents: [{ session_id: 's1', agent_id: 'a1', parent_tool_use_id: 'T', agent_type: 'Explore', description: 'd' }],
    checkpoint: { read_offset: 500, size_seen: 500, parser_version: 1 },
  });

  // The subagent call carries no prompt_id of its own; the rollup must supply pX.
  store.upsertBatch({
    file: { source_path: '/tmp/x/s1/subagents/agent-a1.jsonl', provider: 'claude', session_id: 's1', agent_id: 'a1' },
    calls: [makeDb.call({ call_key: 'k3', session_id: 's1', agent_id: 'a1', prompt_id: null, output: 7, ts: 3000, line_offset: 4 })],
    checkpoint: { read_offset: 60, size_seen: 60, parser_version: 1 },
  });

  // Session s2: an independent call in another session.
  store.upsertBatch({
    file: { source_path: '/tmp/x/s2.jsonl', provider: 'claude', session_id: 's2', agent_id: '' },
    calls: [makeDb.call({ call_key: 'k4', session_id: 's2', prompt_id: 'pZ', output: 1, ts: 4000 })],
    checkpoint: { read_offset: 20, size_seen: 20, parser_version: 1 },
  });

  const sessions = ['s1', 's2'];
  assert.deepEqual(makeDb.storedRollup(store.db, sessions), makeDb.freshRollup(store.db, sessions));

  const subRow = store.db
    .prepare("SELECT * FROM usage_rollup WHERE session_id = 's1' AND agent_id = 'a1'")
    .get();
  assert.ok(subRow, 'the subagent rollup row exists');
  assert.equal(subRow.prompt_id, 'pX');
  assert.equal(subRow.calls, 1);
});

S.test('a throw mid-batch rolls back the facts, the checkpoint and the rollup', () => {
  const store = makeDb.open(makeDb.makeDbPath());

  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k1' }), makeDb.call({ call_key: 'k2' })],
    checkpoint: { read_offset: 100, size_seen: 100, parser_version: 1, skipped_lines_delta: 3 },
  });

  const callsBefore = store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n;
  const rollupBefore = JSON.stringify(store.db.prepare('SELECT * FROM usage_rollup ORDER BY 1,2,3,4').all());
  const fileBefore = store.getFile(S.FILE.source_path);
  assert.equal(callsBefore, 2);
  assert.equal(fileBefore.read_offset, 100);
  assert.equal(fileBefore.skipped_lines, 3);

  assert.throws(
    () => store.upsertBatch({
      file: S.FILE,
      calls: [
        makeDb.call({ call_key: 'k3' }),
        makeDb.call({ call_key: 'k4', session_id: null }), // NOT NULL violation, placed after a valid row
      ],
      checkpoint: { read_offset: 200, size_seen: 200, parser_version: 1, skipped_lines_delta: 5 },
    }),
    /NOT NULL/
  );

  const callsAfter = store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n;
  const rollupAfter = JSON.stringify(store.db.prepare('SELECT * FROM usage_rollup ORDER BY 1,2,3,4').all());
  const fileAfter = store.getFile(S.FILE.source_path);

  assert.equal(callsAfter, callsBefore, 'no valid calls from the failed batch persist');
  assert.equal(rollupAfter, rollupBefore, 'the rollup is unchanged');
  assert.equal(fileAfter.read_offset, 100, 'the checkpoint did not advance');
  assert.equal(fileAfter.skipped_lines, 3, 'skipped_lines did not advance');
});

S.test('backfill run helpers round trip: create, queue, counters, status, active/last', () => {
  const store = makeDb.open(makeDb.makeDbPath());

  assert.equal(store.activeRun(), null);
  const runId = store.createRun({
    parserVersion: 1,
    reason: 'first-boot',
    files: [{ path: '/a.jsonl', size: 100 }, { path: '/b.jsonl', size: 250 }],
  });
  assert.ok(Number.isInteger(runId));

  const run = store.activeRun();
  assert.equal(run.run_id, runId);
  assert.equal(run.status, 'queued');
  assert.equal(run.files_total, 2);
  assert.equal(run.bytes_total, 350);
  assert.equal(run.files_done, 0);

  assert.deepEqual(store.nextQueued(runId, 10).map((r) => r.ord), [0, 1]);

  store.markQueued(runId, 0, { bytes: 100, calls: 3 });
  const afterMark = store.db.prepare('SELECT * FROM usage_backfill_runs WHERE run_id = ?').get(runId);
  assert.equal(afterMark.files_done, 1);
  assert.equal(afterMark.bytes_done, 100);
  assert.equal(afterMark.calls_upserted, 3);
  assert.deepEqual(store.nextQueued(runId, 10).map((r) => r.ord), [1]);

  store.setRunStatus(runId, 'running');
  const running = store.db.prepare('SELECT * FROM usage_backfill_runs WHERE run_id = ?').get(runId);
  assert.ok(running.started_at, 'started_at is stamped on the first running');
  assert.equal(running.finished_at, null);

  store.setRunStatus(runId, 'done');
  const done = store.db.prepare('SELECT * FROM usage_backfill_runs WHERE run_id = ?').get(runId);
  assert.ok(done.finished_at, 'finished_at is stamped on done');
  assert.equal(store.activeRun(), null, 'a done run is not active');
  assert.equal(store.lastRun(1).run_id, runId);
  assert.equal(store.lastRun(2), null);
});

S.test('regression: a sparse file pass never erases session_id/agent_id a fuller pass recorded', () => {
  const store = makeDb.open(makeDb.makeDbPath());

  // First pass knows the session (an earlier slice carried session_meta).
  store.upsertBatch({
    file: { source_path: '/tmp/codex/rollout-9.jsonl', provider: 'codex', session_id: 'sess-c', agent_id: 'thread-c' },
    checkpoint: { read_offset: 10, size_seen: 10, parser_version: 1 },
  });
  let row = store.getFile('/tmp/codex/rollout-9.jsonl');
  assert.equal(row.session_id, 'sess-c');
  assert.equal(row.agent_id, 'thread-c');

  // Second pass is sparser: session_id null, agent_id '' (no session_meta yet).
  store.upsertBatch({
    file: { source_path: '/tmp/codex/rollout-9.jsonl', provider: 'codex', session_id: null, agent_id: '' },
    checkpoint: { read_offset: 20, size_seen: 20, parser_version: 1 },
  });
  row = store.getFile('/tmp/codex/rollout-9.jsonl');
  assert.equal(row.session_id, 'sess-c', 'a NULL session_id must not clobber a known one');
  assert.equal(row.agent_id, 'thread-c', "an empty agent_id must not clobber a known one");

  // A LATER pass that DOES carry a session/agent fills forward as usual.
  store.upsertBatch({
    file: { source_path: '/tmp/codex/rollout-9.jsonl', provider: 'codex', session_id: 'sess-c2', agent_id: 'thread-c2' },
    checkpoint: { read_offset: 30, size_seen: 30, parser_version: 1 },
  });
  row = store.getFile('/tmp/codex/rollout-9.jsonl');
  assert.equal(row.session_id, 'sess-c2');
  assert.equal(row.agent_id, 'thread-c2');
});

S.test('regression: markQueued is idempotent for the same (run_id, ord)', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const runId = store.createRun({
    parserVersion: 1,
    reason: 'first-boot',
    files: [{ path: '/a.jsonl', size: 100 }, { path: '/b.jsonl', size: 250 }],
  });

  store.markQueued(runId, 0, { bytes: 100, calls: 3 });
  // A retry of the SAME ord must not advance any counter.
  store.markQueued(runId, 0, { bytes: 100, calls: 3 });

  const run = store.db.prepare('SELECT * FROM usage_backfill_runs WHERE run_id = ?').get(runId);
  assert.equal(run.files_done, 1, 'files_done advances once, not per call');
  assert.equal(run.bytes_done, 100);
  assert.equal(run.calls_upserted, 3);

  // The other ord still advances normally.
  store.markQueued(runId, 1, { bytes: 250, calls: 5 });
  const after = store.db.prepare('SELECT * FROM usage_backfill_runs WHERE run_id = ?').get(runId);
  assert.equal(after.files_done, 2);
  assert.equal(after.bytes_done, 350);
  assert.equal(after.calls_upserted, 8);
});

S.test('purge nulls a prompt preview and a re-upsert never refills it', () => {
  const store = makeDb.open(makeDb.makeDbPath());

  store.upsertBatch({
    file: S.FILE,
    prompts: [{ session_id: 's1', prompt_id: 'p1', ts: 1, preview: 'hello' }],
    checkpoint: { read_offset: 1, size_seen: 1, parser_version: 1 },
  });
  assert.equal(store.db.prepare("SELECT preview FROM usage_prompts WHERE prompt_id = 'p1'").get().preview, 'hello');

  // One state change: the durable tombstone is recorded and the stored text is cleared. The
  // result is 0/1 (did any durable purge state move?), not a count of statements.
  assert.equal(store.purgePromptText('s1', 'p1'), 1);
  assert.equal(store.db.prepare("SELECT preview FROM usage_prompts WHERE prompt_id = 'p1'").get().preview, null);
  assert.equal(store.isPromptPurged('s1', 'p1'), true, 'the purge is recorded as durable state');
  assert.equal(store.isPromptPurged('s1', 'other'), false);

  store.upsertBatch({
    file: S.FILE,
    prompts: [{ session_id: 's1', prompt_id: 'p1', ts: 2, preview: 'world' }],
    checkpoint: { read_offset: 2, size_seen: 2, parser_version: 1 },
  });
  assert.equal(store.db.prepare("SELECT preview FROM usage_prompts WHERE prompt_id = 'p1'").get().preview, null);

  // A repeat purge is a no-op (the tombstone already exists, the text is already cleared)...
  assert.equal(store.purgePromptText('s1', 'p1'), 0, 'purging the same prompt twice changes nothing');
  // ...while a purge of a prompt no read has seen yet records the tombstone, so a later read
  // cannot resurrect it. That IS a state change, so it reports 1.
  assert.equal(store.purgePromptText('s1', 'nope'), 1);
  store.upsertBatch({
    file: S.FILE,
    prompts: [{ session_id: 's1', prompt_id: 'nope', ts: 3, preview: 'arrived later', text: 'arrived later' }],
    checkpoint: { read_offset: 3, size_seen: 3, parser_version: 1 },
  });
  const late = store.db.prepare("SELECT * FROM usage_prompts WHERE prompt_id = 'nope'").get();
  assert.equal(late.preview, null, 'a prompt read after its purge is born purged');
  assert.equal(late.text, null);
});

S.test('reset:true replaces the file\'s previous facts and re-derives the rollup', () => {
  const store = makeDb.open(makeDb.makeDbPath());

  // A v1-style read of file F: 3 calls under key form A, plus an agent row for the
  // session. The v1 Codex parser keyed token_count calls by byte offset.
  store.upsertBatch({
    file: { source_path: '/tmp/codex/rollout-r.jsonl', provider: 'codex', session_id: 'sess-r', agent_id: 'thread-r' },
    calls: [
      makeDb.call({ call_key: 'codex-tc:thread-r:100', session_id: 'sess-r', agent_id: 'thread-r', input: 10, output: 2, ts: 1000 }),
      makeDb.call({ call_key: 'codex-tc:thread-r:200', session_id: 'sess-r', agent_id: 'thread-r', input: 20, output: 4, ts: 2000 }),
      makeDb.call({ call_key: 'codex-tc:thread-r:300', session_id: 'sess-r', agent_id: 'thread-r', input: 30, output: 6, ts: 3000 }),
    ],
    agents: [{ session_id: 'sess-r', agent_id: 'thread-r', parent_agent_id: 'thread-parent', agent_type: 'old' }],
    checkpoint: { read_offset: 400, size_seen: 400, parser_version: 1 },
  });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 3);

  // A v2-style re-read from 0: 2 calls under key form B, and the file's identity moved
  // (the v2 Codex parser stores the root under ''). reset:true must delete the v1 rows
  // (and the stale agent row) BEFORE inserting the new facts.
  const reset = store.upsertBatch({
    file: { source_path: '/tmp/codex/rollout-r.jsonl', provider: 'codex', session_id: 'sess-r', agent_id: '' },
    calls: [
      makeDb.call({ call_key: 'codex-tc:thread-r:aaaa', session_id: 'sess-r', agent_id: '', input: 11, output: 3, ts: 1100 }),
      makeDb.call({ call_key: 'codex-tc:thread-r:bbbb', session_id: 'sess-r', agent_id: '', input: 22, output: 5, ts: 2200 }),
    ],
    checkpoint: { read_offset: 400, size_seen: 400, parser_version: 2 },
    reset: true,
  });
  assert.equal(reset.callsWritten, 2);

  // Exactly the two new keys remain for this file -- no stale v1 row survived.
  const keys = store.db.prepare('SELECT call_key FROM usage_calls ORDER BY call_key').all().map((r) => r.call_key);
  assert.deepEqual(keys, ['codex-tc:thread-r:aaaa', 'codex-tc:thread-r:bbbb']);

  // The stale agent row is gone.
  assert.equal(
    store.db.prepare('SELECT count(*) AS n FROM usage_agents WHERE session_id = ? AND agent_id = ?').get('sess-r', 'thread-r').n,
    0,
    'the previous agent row is deleted',
  );

  // The rollup sums ONLY the two new calls (input 11 + 22 = 33, output 3 + 5 = 8).
  const rollup = store.db.prepare('SELECT * FROM usage_rollup WHERE session_id = ?').get('sess-r');
  assert.equal(rollup.calls, 2);
  assert.equal(rollup.input, 33);
  assert.equal(rollup.output, 8);
  // And it agrees with a fresh GROUP BY (no stale sessions left behind).
  assert.deepEqual(makeDb.storedRollup(store.db, ['sess-r']), makeDb.freshRollup(store.db, ['sess-r']));
});

S.test('reset:true on a brand-new file is a no-op (nothing to delete)', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const result = store.upsertBatch({
    file: { source_path: '/tmp/codex/rollout-new.jsonl', provider: 'codex', session_id: 's-n', agent_id: '' },
    calls: [makeDb.call({ call_key: 'k-new', session_id: 's-n', output: 1 })],
    checkpoint: { read_offset: 10, size_seen: 10, parser_version: 2 },
    reset: true,
  });
  assert.equal(result.callsWritten, 1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 1);
});

S.test('walCheckpointPassive and listFilesForSessions behave', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  store.upsertBatch({ file: S.FILE, calls: [makeDb.call()], checkpoint: { read_offset: 1, size_seen: 1, parser_version: 1 } });
  store.walCheckpointPassive();
  const files = store.listFilesForSessions(['s1']);
  assert.equal(files.length, 1);
  assert.equal(files[0].source_path, S.FILE.source_path);
  assert.deepEqual(store.listFilesForSessions(['nope']), []);
});

S.test('upsertBatch work is linear in the rows: no prepare, a constant number of statement runs per row, one transaction per batch', () => {
  // Work counter (clock-free design): the former 30 µs/row bound stood for "statements are prepared
  // once at open, each row costs a constant number of statement runs, one transaction per batch" (a wall-clock
  // sample measured 5..86 µs/row for byte-identical work). Per batch of N claude calls with recompute: false the
  // store runs upsertFileStmt.get once, upsertCallStmt.run once per call and bumpMetaStmt.run once (the batch
  // changed facts): runs(N) = N + C with the per-batch constant C = 2, so runs(4000) = 4*runs(1000) - 3*C.
  const measure = (n) => {
    const { Database, counts } = makeDb.countingDriver();
    const store = S.openUsageLedger(makeDb.makeDbPath(), { Database });
    S.STORES.push(store);
    const before = { ...counts };
    assert.ok(before.prepares > 50, `the counting handle saw the ${before.prepares} statements prepared at open`);
    const result = store.upsertBatch({ file: S.FILE, calls: makeDb.bulkCalls(0, n), recompute: false });
    const work = { prepares: counts.prepares - before.prepares, runs: counts.runs - before.runs, transactions: counts.transactions - before.transactions };
    assert.equal(result.callsWritten, n);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, n);
    return work;
  };
  const small = measure(1000);
  const large = measure(4000);
  for (const [n, work] of [[1000, small], [4000, large]]) {
    assert.equal(work.prepares, 0, `N=${n}: upsertBatch prepared ${work.prepares} statements (all are prepared at open)`);
    assert.equal(work.transactions, 1, `N=${n}: ${work.transactions} transactions for one batch call`);
  }
  const perBatch = small.runs - 1000;
  assert.equal(large.runs - 4000, perBatch, `statement runs ${small.runs} (N=1000) and ${large.runs} (N=4000) differ by more than one run per row`);
  assert.equal(perBatch, 2, `per-batch statement runs ${perBatch} (upsertFile + bumpMeta)`);
  assert.equal(large.runs, 4 * small.runs - 3 * perBatch);
});

S.test('50,000 calls upsert in 10,000-call batches and roll up to 50,000 calls', () => {
  const TOTAL = 50000;
  const BATCH = 10000;
  const store = makeDb.open(makeDb.makeDbPath());
  for (let base = 0; base < TOTAL; base += BATCH) store.upsertBatch({ file: S.FILE, calls: makeDb.bulkCalls(base, BATCH), recompute: false });
  store.recomputeRollup(['s1']);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, TOTAL);
  assert.equal(store.db.prepare('SELECT sum(calls) AS n FROM usage_rollup').get().n, TOTAL);
});

S.test('a fresh ledger is at the current schema version with the response-identity, prompt-provenance and native-turn columns', () => {
  const store = makeDb.open(makeDb.makeDbPath());

  assert.equal(S.USAGE_LEDGER_SCHEMA_VERSION, 9, 'v7 is the launch-attempt migration, v8 the re-read snapshot, v9 the dsh provider');
  assert.equal(store.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);

  // v8: the two scratch tables a Claude re-read reconciles through. They carry no
  // durable facts -- both are empty outside a pass -- so all they need here is their shape.
  for (const name of ['usage_reread_prior', 'usage_reread_seen']) {
    const sql = store.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    assert.ok(sql, `${name} exists`);
    assert.match(sql.sql, /WITHOUT ROWID/i);
    assert.equal(store.db.prepare(`SELECT count(*) AS n FROM ${name}`).get().n, 0, `${name} starts empty`);
  }

  const columnsOf = (table) => store.db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
  assert.deepEqual(
    columnsOf('usage_calls').filter((name) => name === 'request_id' || name === 'identity_conflict'),
    ['request_id', 'identity_conflict'],
  );
  for (const name of ['provider_message_digest', 'kind', 'text', 'text_truncated', 'source_file_id', 'line_offset', 'native_turn_id']) {
    assert.ok(columnsOf('usage_prompts').includes(name), `usage_prompts.${name}`);
  }
  assert.ok(columnsOf('usage_spawns').includes('source_file_id'));
  assert.ok(columnsOf('usage_session_reported').includes('source_file_id'));

  // The meta table exists, is empty on a fresh ledger, and reads as "no revision yet".
  const metaSql = store.db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_ledger_meta'")
    .get();
  assert.ok(metaSql, 'usage_ledger_meta exists');
  assert.match(metaSql.sql, /WITHOUT ROWID/i);
  assert.equal(store.meta('revision'), null);
  assert.equal(store.revision(), 0);

  // The durable purge tombstone is a table of its own, not a NULL preview: a purge has to
  // outlive the source-scoped reset that deletes and re-creates the prompt row.
  const purgeSql = store.db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_prompt_purges'")
    .get();
  assert.ok(purgeSql, 'usage_prompt_purges exists');
  assert.match(purgeSql.sql, /WITHOUT ROWID/i);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompt_purges').get().n, 0);

  // Alias facts are per SOURCE identity, so a second digest behind one preferred prompt id has
  // somewhere to live.
  const aliasSql = store.db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_prompt_aliases'")
    .get();
  assert.ok(aliasSql, 'usage_prompt_aliases exists');
  assert.match(aliasSql.sql, /WITHOUT ROWID/i);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompt_aliases').get().n, 0);
});

S.test('a v2 ledger migrates to v3 with its facts intact and the new columns defaulted', () => {
  const dbPath = makeDb.makeDbPath();

  // A genuine v2 file: build the current schema, remove the v3 objects, stamp v2.
  const first = makeDb.open(dbPath);
  first.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-legacy', output: 7, model: 'glm-5-3' })],
    prompts: [{ session_id: 's1', prompt_id: 'p-legacy', ts: 5, preview: 'legacy prompt' }],
    spawns: [{ session_id: 's1', tool_use_id: 'T-legacy', prompt_id: 'p-legacy' }],
    reported: { session_id: 's1', total_cost_usd: 1.5, model_usage_json: '{}', observed_line_offset: 3 },
    checkpoint: { read_offset: 10, size_seen: 10, parser_version: 1 },
  });
  makeDb.stripV3(first.db);
  first.db.pragma('user_version = 2');
  first.close();

  const store = S.openUsageLedger(dbPath);
  S.STORES.push(store);
  assert.equal(store.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);

  // The v2 facts survived, and every new column carries its documented default -- no value
  // is invented for a row the migration did not read.
  const legacyCall = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-legacy'").get();
  assert.equal(legacyCall.output, 7);
  assert.equal(legacyCall.request_id, null);
  assert.equal(legacyCall.identity_conflict, 0);

  const legacyPrompt = store.db.prepare("SELECT * FROM usage_prompts WHERE prompt_id = 'p-legacy'").get();
  assert.equal(legacyPrompt.preview, 'legacy prompt');
  assert.equal(legacyPrompt.provider_message_digest, null, 'a pre-v3 row has no source digest to invent');
  assert.equal(legacyPrompt.native_turn_id, null, 'a pre-v5 row has no native turn id to invent');
  assert.equal(legacyPrompt.kind, 'human');
  assert.equal(legacyPrompt.text, null);
  assert.equal(legacyPrompt.text_truncated, 0);
  assert.equal(legacyPrompt.source_file_id, null, 'a pre-v3 row has no recorded source');
  assert.equal(legacyPrompt.line_offset, null);

  assert.equal(store.db.prepare("SELECT source_file_id FROM usage_spawns WHERE tool_use_id = 'T-legacy'").get().source_file_id, null);
  assert.equal(store.db.prepare("SELECT source_file_id FROM usage_session_reported WHERE session_id = 's1'").get().source_file_id, null);
  assert.equal(store.revision(), 0, 'a migration is not a fact change');
});

S.test('only a transaction that changed a fact advances the revision', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });

  const batch = { file: S.FILE, calls: [makeDb.call({ call_key: 'k1', output: 5, output_final: 1 })], checkpoint: checkpoint(10) };
  store.upsertBatch(batch);
  assert.equal(store.revision(), 1, 'the first call is a changed fact');

  // A byte-identical replay (the same file read a second time) changes nothing.
  store.upsertBatch({ ...batch, checkpoint: checkpoint(10) });
  assert.equal(store.revision(), 1, 'a no-op read does not advance the revision');

  // A larger snapshot, a new prompt, a spawn, an agent row and a reported row each count.
  store.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'k1', output: 9, output_final: 1 })], checkpoint: checkpoint(20) });
  assert.equal(store.revision(), 2);

  store.upsertBatch({ file: S.FILE, prompts: [makeDb.prompt()], checkpoint: checkpoint(30) });
  assert.equal(store.revision(), 3);

  store.upsertBatch({
    file: S.FILE,
    spawns: [{ session_id: 's1', tool_use_id: 'T1', prompt_id: 'p1' }],
    agents: [{ session_id: 's1', agent_id: 'a1', agent_type: 'Explore' }],
    reported: { session_id: 's1', total_cost_usd: 2, model_usage_json: '{}', observed_line_offset: 40 },
    checkpoint: checkpoint(40),
  });
  assert.equal(store.revision(), 4, 'one transaction that changed facts is one revision');

  // ... and the same metadata re-read changes nothing.
  store.upsertBatch({
    file: S.FILE,
    spawns: [{ session_id: 's1', tool_use_id: 'T1', prompt_id: 'p1' }],
    agents: [{ session_id: 's1', agent_id: 'a1', agent_type: 'Explore' }],
    reported: { session_id: 's1', total_cost_usd: 2, model_usage_json: '{}', observed_line_offset: 40 },
    checkpoint: checkpoint(50),
  });
  assert.equal(store.revision(), 4, 'a no-op metadata re-read does not advance the revision');

  // A whole-batch rollback leaves the revision where it was (it is written in the same
  // transaction as the facts it counts).
  assert.throws(() => store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-new' }), makeDb.call({ call_key: 'k-bad', session_id: null })],
    checkpoint: checkpoint(60),
  }));
  assert.equal(store.revision(), 4);
});

S.test('a re-read fills missing request_id/model evidence and never regresses a count', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  const row = (over) => ({ file: S.FILE, calls: [makeDb.call({ call_key: 'glm-1', model: null, request_id: null, output: 10, output_final: 0, ...over })], checkpoint: checkpoint(10) });

  // Snapshot 1: the id is known, the model/requestId are not.
  store.upsertBatch(row({}));
  let stored = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'glm-1'").get();
  assert.equal(stored.model, null);
  assert.equal(stored.request_id, null);

  // Snapshot 2: metadata-only correction (same output, no finality change) still lands.
  store.upsertBatch(row({ model: 'glm-5-3', request_id: 'req-2' }));
  stored = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'glm-1'").get();
  assert.equal(stored.model, 'glm-5-3', 'later nonempty model evidence fills a missing model');
  assert.equal(stored.request_id, 'req-2');
  assert.equal(stored.identity_conflict, 0, 'filling an ABSENT value is not a conflict');

  // Snapshot 3: a sparse re-read (no model/requestId) must not erase what is known.
  store.upsertBatch(row({ output: 10, output_final: 0 }));
  stored = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'glm-1'").get();
  assert.equal(stored.model, 'glm-5-3');
  assert.equal(stored.request_id, 'req-2');

  // Snapshot 4: a smaller, still-streaming snapshot never regresses output or finality.
  store.upsertBatch(row({ output: 4, output_final: 1, model: 'glm-5-3', request_id: 'req-2' }));
  stored = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'glm-1'").get();
  assert.equal(stored.output, 10, 'the max output is kept');
  assert.equal(stored.output_final, 1, 'finality is a max, never lost');
});

S.test('a differing nonempty request_id on one identity is flagged, never re-labelled', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = () => ({ read_offset: 1, size_seen: 1, parser_version: 3 });

  store.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'glm-2', model: 'glm-5-3', request_id: 'req-a', output: 5 })], checkpoint: checkpoint() });
  store.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'glm-2', model: 'glm-5-3', request_id: 'req-b', output: 5 })], checkpoint: checkpoint() });

  const stored = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'glm-2'").get();
  assert.equal(stored.request_id, 'req-a', 'the first nonempty requestId is kept, not re-labelled');
  assert.equal(stored.identity_conflict, 1, 'the disagreement is recorded');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 1, 'not a second response');

  // A later snapshot that agrees with the FIRST value does not clear the flag.
  store.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'glm-2', model: 'glm-5-3', request_id: 'req-a', output: 6 })], checkpoint: checkpoint() });
  assert.equal(store.db.prepare("SELECT identity_conflict FROM usage_calls WHERE call_key = 'glm-2'").get().identity_conflict, 1);
});

S.test('two sessions using the same response id stay two calls with two rollups', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = () => ({ read_offset: 1, size_seen: 1, parser_version: 3 });

  store.upsertBatch({
    file: { source_path: '/tmp/x/one.jsonl', provider: 'claude', session_id: 's1', agent_id: '' },
    calls: [makeDb.call({ call_key: 'claude:s1::glm_shared', session_id: 's1', prompt_id: 'p1', output: 1 })],
    checkpoint: checkpoint(),
  });
  store.upsertBatch({
    file: { source_path: '/tmp/x/two.jsonl', provider: 'claude', session_id: 's2', agent_id: '' },
    calls: [makeDb.call({ call_key: 'claude:s2::glm_shared', session_id: 's2', prompt_id: 'p2', output: 2 })],
    checkpoint: checkpoint(),
  });

  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 2);
  assert.deepEqual(
    store.db.prepare('SELECT session_id, calls FROM usage_rollup ORDER BY session_id').all(),
    [{ session_id: 's1', calls: 1 }, { session_id: 's2', calls: 1 }],
  );
});

// "Reprice rows when relevant token/model metadata changes; rollup recomputed atomically."
S.test('a metadata-only correction reprices the row and re-derives its rollup in the same transaction', () => {
  const store = makeDb.open(makeDb.makeDbPath());

  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-price', model: null, cost_micros: null, price_version: null, output: 10 })],
    checkpoint: { read_offset: 1, size_seen: 1, parser_version: 3 },
  });
  const before = store.db.prepare('SELECT * FROM usage_rollup WHERE session_id = ?').get('s1');
  assert.equal(before.cost_micros, null);
  assert.equal(before.unpriced_calls, 1);

  // The model arrives on a later snapshot with the SAME output: the row is repriced, and the
  // rollup is re-derived before the transaction commits.
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-price', model: 'glm-5-3', cost_micros: 4200, price_version: 'v9', output: 10 })],
    checkpoint: { read_offset: 2, size_seen: 2, parser_version: 3 },
  });

  const row = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-price'").get();
  assert.equal(row.model, 'glm-5-3');
  assert.equal(row.cost_micros, 4200);
  assert.equal(row.price_version, 'v9');

  const after = store.db.prepare('SELECT * FROM usage_rollup WHERE session_id = ?').get('s1');
  assert.equal(after.cost_micros, 4200);
  assert.equal(after.unpriced_calls, 0);
  assert.deepEqual(makeDb.storedRollup(store.db, ['s1']), makeDb.freshRollup(store.db, ['s1']));

  // A later, smaller snapshot must not wipe the price it already knows.
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-price', model: 'glm-5-3', cost_micros: null, price_version: null, output: 3 })],
    checkpoint: { read_offset: 3, size_seen: 3, parser_version: 3 },
  });
  const kept = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-price'").get();
  assert.equal(kept.cost_micros, 4200, 'a mid-stream snapshot never un-prices a known row');
  assert.equal(kept.price_version, 'v9');
});

S.test('reset replaces exactly the metadata its own source wrote', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset, version = 3) => ({ read_offset: offset, size_seen: offset, parser_version: version });
  const fileA = { source_path: '/tmp/x/a.jsonl', provider: 'claude', session_id: 'sA', agent_id: '' };
  const fileB = { source_path: '/tmp/x/b.jsonl', provider: 'claude', session_id: 'sB', agent_id: '' };

  store.upsertBatch({
    file: fileA,
    calls: [makeDb.call({ call_key: 'a-1', session_id: 'sA', output: 1 })],
    prompts: [makeDb.prompt({ session_id: 'sA', prompt_id: 'pA1' })],
    spawns: [{ session_id: 'sA', tool_use_id: 'T-A1', prompt_id: 'pA1' }],
    reported: { session_id: 'sA', total_cost_usd: 1, model_usage_json: '{}', observed_line_offset: 1 },
    checkpoint: checkpoint(10),
  });
  store.upsertBatch({
    file: fileB,
    calls: [makeDb.call({ call_key: 'b-1', session_id: 'sB', output: 2 })],
    prompts: [makeDb.prompt({ session_id: 'sB', prompt_id: 'pB1' })],
    spawns: [{ session_id: 'sB', tool_use_id: 'T-B1', prompt_id: 'pB1' }],
    reported: { session_id: 'sB', total_cost_usd: 2, model_usage_json: '{}', observed_line_offset: 1 },
    checkpoint: checkpoint(10),
  });

  // A v2-style re-read of A from 0: different prompt/spawn ids, and no reported row yet.
  // A CLAUDE re-read deletes nothing up front. The facts A wrote under the OLD
  // reading go away only because this pass OBSERVED the vendor ids they came from (the file still
  // carries those records) and the new reading no longer emits them. A's call key is not in the
  // `claude:<session>:<agent>:<message.id>` form, so it has no derivable vendor id at all and is
  // swept for that reason; `final: true` is the EOF slice that runs the sweep.
  store.upsertBatch({
    file: fileA,
    calls: [makeDb.call({ call_key: 'a-2', session_id: 'sA', output: 3 })],
    prompts: [makeDb.prompt({ session_id: 'sA', prompt_id: 'pA2' })],
    spawns: [{ session_id: 'sA', tool_use_id: 'T-A2', prompt_id: 'pA2' }],
    checkpoint: checkpoint(10),
    reset: true,
    observed: { responses: [], prompts: ['pA1'], toolUses: ['T-A1'] },
    final: true,
  });

  const idsOf = (table, column) => store.db.prepare(`SELECT ${column} AS v FROM ${table} ORDER BY 1`).all().map((r) => r.v);
  assert.deepEqual(idsOf('usage_prompts', 'prompt_id'), ['pA2', 'pB1'], "A's old prompt is gone, B's is untouched");
  assert.deepEqual(idsOf('usage_spawns', 'tool_use_id'), ['T-A2', 'T-B1']);
  // A's reported row is gone (the re-read has not restated it yet) and B's survives.
  assert.deepEqual(idsOf('usage_session_reported', 'session_id'), ['sB']);
  assert.deepEqual(idsOf('usage_calls', 'call_key'), ['a-2', 'b-1']);
});

S.test('a pre-v3 row with no source provenance is filled truthfully by a re-read, never invented or duplicated', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = () => ({ read_offset: 1, size_seen: 1, parser_version: 3 });

  // A legacy row: no source_file_id, no line_offset, no digest, text never recorded. This is
  // what a v2 writer left behind, and nothing here can prove which file produced it.
  store.db
    .prepare("INSERT INTO usage_prompts (session_id, prompt_id, ts, preview) VALUES ('s1', 'p-legacy', 1, 'legacy preview')")
    .run();

  store.upsertBatch({
    file: S.FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-legacy', preview: 're-read preview', text: 're-read text', provider_message_digest: 'digest-1', line_offset: 42 })],
    checkpoint: checkpoint(),
  });

  const rows = store.db.prepare("SELECT * FROM usage_prompts WHERE prompt_id = 'p-legacy'").all();
  assert.equal(rows.length, 1, 'the re-read fills the row rather than inserting a duplicate');
  assert.equal(rows[0].preview, 'legacy preview', 'the first-seen display copy is kept');
  assert.equal(rows[0].text, 're-read text', 'the text a pre-v3 writer never stored is filled');
  assert.equal(rows[0].provider_message_digest, 'digest-1', 'the source digest is filled');
  assert.equal(rows[0].source_file_id, store.getFile(S.FILE.source_path).file_id, 'the source is recorded');
  assert.equal(rows[0].line_offset, 42);

  // The fill is idempotent: a third read changes nothing at all.
  const dump = () => JSON.stringify(store.db.prepare('SELECT * FROM usage_prompts').all());
  const beforeReplay = dump();
  store.upsertBatch({
    file: S.FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-legacy', preview: 're-read preview', text: 're-read text', provider_message_digest: 'digest-1', line_offset: 42 })],
    checkpoint: checkpoint(),
  });
  assert.equal(dump(), beforeReplay);
});

S.test('the purge tombstone covers the text column, so no re-read refills purged prompt text', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = () => ({ read_offset: 1, size_seen: 1, parser_version: 3 });
  const row = { file: S.FILE, prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-purge', preview: 'secret preview', text: 'secret text' })], checkpoint: checkpoint() };

  store.upsertBatch(row);
  assert.equal(store.purgePromptText('s1', 'p-purge'), 1);
  const purged = store.db.prepare("SELECT * FROM usage_prompts WHERE prompt_id = 'p-purge'").get();
  assert.equal(purged.preview, null);
  assert.equal(purged.text, null, 'the purge clears the text column too');

  store.upsertBatch(row);
  const refilled = store.db.prepare("SELECT * FROM usage_prompts WHERE prompt_id = 'p-purge'").get();
  assert.equal(refilled.preview, null, 'a re-read never refills a purged preview');
  assert.equal(refilled.text, null, 'a re-read never refills purged text');
});

// =============================================================================================
// Purge fixes: durable purge tombstone, per-column count merge, merged-fact
// pricing, purge/revision atomicity, conflict-replay idempotence.
// =============================================================================================

S.PURGE_FILE = { source_path: '/tmp/x/purge.jsonl', provider: 'claude', session_id: 's1', agent_id: '' };

S.test('fix 1: a purge survives a source reset and the replay that follows it', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  const purgedPrompt = makeDb.prompt({ session_id: 's1', prompt_id: 'p1', preview: 'secret preview', text: 'secret text' });

  store.upsertBatch({ file: S.PURGE_FILE, prompts: [purgedPrompt], checkpoint: checkpoint(10) });
  assert.equal(store.db.prepare("SELECT text FROM usage_prompts WHERE prompt_id = 'p1'").get().text, 'secret text');

  // The user purges it: both stored copies go, and the tombstone is recorded.
  assert.equal(store.purgePromptText('s1', 'p1'), 1, 'a purge reports one state change');
  assert.equal(store.isPromptPurged('s1', 'p1'), true);

  // The source is re-read from byte 0 (a parser-version or head-fingerprint change discards
  // the checkpoint), which DELETES this source's prompt rows and re-inserts them from the
  // transcript. A tombstone carried on the row itself would die here; this one cannot.
  store.upsertBatch({ file: S.PURGE_FILE, prompts: [purgedPrompt], checkpoint: checkpoint(10), reset: true });

  const replayed = store.db.prepare("SELECT * FROM usage_prompts WHERE prompt_id = 'p1'").get();
  assert.ok(replayed, 'the prompt row is back (counts and attribution are unchanged by a purge)');
  assert.equal(replayed.preview, null, 'a replayed purge must not restore the preview');
  assert.equal(replayed.text, null, 'a replayed purge must not restore the text');
  assert.equal(store.isPromptPurged('s1', 'p1'), true, 'the tombstone outlived the reset');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompt_purges').get().n, 1);

  // Re-reading the file again (no reset this time) is still purged.
  store.upsertBatch({ file: S.PURGE_FILE, prompts: [purgedPrompt], checkpoint: checkpoint(20) });
  assert.equal(store.db.prepare("SELECT text FROM usage_prompts WHERE prompt_id = 'p1'").get().text, null);
});

S.test('fix 1: a legacy NULL-preview row with no tombstone is still not re-filled', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  // A row an older writer left with no preview at all, and no purge record to explain it.
  store.db
    .prepare("INSERT INTO usage_prompts (session_id, prompt_id, ts, preview) VALUES ('s1', 'p-legacy-null', 1, NULL)")
    .run();

  store.upsertBatch({
    file: S.PURGE_FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-legacy-null', preview: 're-read preview', text: 're-read text' })],
    checkpoint: { read_offset: 1, size_seen: 1, parser_version: 3 },
  });

  const row = store.db.prepare("SELECT * FROM usage_prompts WHERE prompt_id = 'p-legacy-null'").get();
  assert.equal(row.preview, null, 'a NULL preview is never re-filled (conservative: it may have been a purge)');
  assert.equal(row.text, null, 'and text is not filled beside a NULL preview');
});

S.test('fix 4: a purge advances the revision atomically, and a repeat purge does not', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  store.upsertBatch({
    file: S.PURGE_FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p1', preview: 'x', text: 'x' })],
    checkpoint: { read_offset: 1, size_seen: 1, parser_version: 3 },
  });
  const before = store.revision();

  store.purgePromptText('s1', 'p1');
  assert.equal(store.revision(), before + 1, 'a purge is a fact change and is counted in the same transaction');

  // A repeat purge of an already-purged prompt changes nothing, so it counts nothing.
  assert.equal(store.purgePromptText('s1', 'p1'), 0);
  assert.equal(store.revision(), before + 1, 'an identical repeat purge is a no-op');
});