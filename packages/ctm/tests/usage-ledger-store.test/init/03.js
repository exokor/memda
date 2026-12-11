'use strict';
const S = require('../state');
const makeDb = require('../parts/01-make-db');
const assert = require('node:assert/strict');
const WORKER_CTM_ID = '5e55d66f-5e55-4308-8c26-78f29def8031';



S.test('a fresh ledger and a v7 file both end at the current version with the re-read snapshot tables, and a re-open is idempotent', () => {
  assert.equal(S.USAGE_LEDGER_SCHEMA_VERSION, 9, 'the re-read snapshot tables are what the v8 step adds; v9 adds the dsh provider');
  // Fresh: the baseline path creates the whole v8 shape.
  const fresh = makeDb.open(makeDb.makeDbPath());
  assert.equal(fresh.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);
  makeDb.assertAttemptSchema(fresh, 'fresh');
  makeDb.assertRereadSchema(fresh, 'fresh');

  // A genuine v7 file: build the current schema, drop the v8 objects, stamp v7. The migration ladder
  // then has to walk 8 on top of the v7 tables.
  const dbPath = makeDb.makeDbPath();
  const first = makeDb.open(dbPath);
  first.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'k-v7', output: 3, output_final: 1 })] });
  first.db.exec('DROP TABLE usage_reread_prior; DROP TABLE usage_reread_seen');
  first.db.pragma('user_version = 7');
  first.close();

  const migrated = S.openUsageLedger(dbPath);
  S.STORES.push(migrated);
  assert.equal(migrated.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);
  makeDb.assertAttemptSchema(migrated, 'v7 -> v8');
  makeDb.assertRereadSchema(migrated, 'v7 -> v8');
  // The v7 facts are untouched by a pure-DDL step.
  assert.equal(migrated.db.prepare("SELECT count(*) AS n FROM usage_calls WHERE call_key = 'k-v7'").get().n, 1);

  // Idempotent: opening the migrated file again runs no step a second time and loses nothing.
  migrated.close();
  const reopened = S.openUsageLedger(dbPath);
  S.STORES.push(reopened);
  assert.equal(reopened.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);
  makeDb.assertRereadSchema(reopened, 're-open at v8');
  assert.equal(reopened.db.prepare("SELECT count(*) AS n FROM usage_calls WHERE call_key = 'k-v7'").get().n, 1);
});

S.test('a source-scoped reset replaces exactly the attempts that file wrote', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const other = { source_path: '/tmp/x/other.jsonl', provider: 'claude', session_id: 's-other', agent_id: '' };

  store.upsertBatch({
    file: S.FILE,
    attempts: [makeDb.attemptRow({ call_id: 'toolu_1' }), makeDb.attemptRow({ call_id: 'toolu_2', tool: 'resume', arg_key: WORKER_CTM_ID })],
  });
  store.upsertBatch({ file: other, attempts: [makeDb.attemptRow({ session_id: 's-other', call_id: 'toolu_other' })] });
  const fileId = store.getFile(S.FILE.source_path).file_id;
  const rows = makeDb.attemptRows(store);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.filter((r) => r.source_file_id === fileId).map((r) => r.call_id), ['toolu_1', 'toolu_2']);

  // Re-reading the SAME attempt is idempotent (the primary key is the lead's own session + call id)
  // and a byte-identical replay never advances the revision: the conditional upsert has to report 0
  // changes for a row whose every column already matches, or a no-op pass would look like a fact
  // change to every reader of `revision`.
  const revision = store.revision();
  store.upsertBatch({ file: S.FILE, attempts: [makeDb.attemptRow({ call_id: 'toolu_1' })] });
  assert.equal(makeDb.attemptRows(store).length, 3);
  assert.equal(store.revision(), revision, 'the row is re-written, the revision does not move');

  // A re-read from 0 replaces this source's attempts rather than upserting beside them: a stale
  // attempt would otherwise keep resolving an edge for a call the re-read no longer makes.
  // The replacement happens because this pass OBSERVED the vendor `tool_use` ids the old
  // attempts came from while no longer emitting them -- never because a re-read deletes up front.
  store.upsertBatch({
    file: S.FILE,
    attempts: [makeDb.attemptRow({ call_id: 'toolu_3' })],
    reset: true,
    observed: { toolUses: ['toolu_1', 'toolu_2'] },
    final: true,
  });
  const after = makeDb.attemptRows(store);
  assert.equal(after.length, 2, 'one stale row per file is replaced, never accumulated');
  assert.deepEqual(after.filter((r) => r.source_file_id === fileId).map((r) => r.call_id), ['toolu_3']);
  // Another source's attempts are never touched by this file's reset.
  assert.deepEqual(after.filter((r) => r.source_file_id !== fileId).map((r) => r.call_id), ['toolu_other']);

  // The columns round-trip exactly as the parsers emit them, and an absent prompt/argument is
  // stored as NULL, never coerced to a string.
  store.upsertBatch({ file: S.FILE, attempts: [makeDb.attemptRow({ call_id: 'toolu_4', prompt_id: null, arg_key: null })] });
  assert.deepEqual(makeDb.attemptRows(store).filter((r) => r.call_id === 'toolu_4'), [{
    session_id: 's1', call_id: 'toolu_4', prompt_id: null, tool: 'delegate',
    arg_key: null, ts: 1000, source_file_id: fileId, line_offset: 5,
  }]);
});

// --- A Claude re-read never deletes a fact whose source row the vendor removed -----

S.test('the EOF sweep deletes a prior fact whose vendor id was observed and keeps the one whose was not', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 4 });
  const file = { source_path: '/tmp/x/reread-main.jsonl', provider: 'claude', session_id: 's-reread', agent_id: '' };
  const counts = () => ({
    calls: store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n,
    prompts: store.db.prepare('SELECT count(*) AS n FROM usage_prompts').get().n,
    prior: store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior').get().n,
    seen: store.db.prepare('SELECT count(*) AS n FROM usage_reread_seen').get().n,
  });

  // The first reading: two calls and two prompts. `msg_dropped`/`p_dropped` come from rows the
  // vendor still has; `msg_kept`/`p_kept` come from rows it later removed.
  store.upsertBatch({
    file,
    calls: [
      makeDb.call({ call_key: 'claude:s-reread::msg_kept', session_id: 's-reread', prompt_id: 'p_kept', output: 1 }),
      makeDb.call({ call_key: 'claude:s-reread::msg_dropped', session_id: 's-reread', prompt_id: 'p_dropped', output: 2 }),
    ],
    prompts: [
      makeDb.prompt({ session_id: 's-reread', prompt_id: 'p_kept', ts: 1 }),
      makeDb.prompt({ session_id: 's-reread', prompt_id: 'p_dropped', ts: 2 }),
    ],
    checkpoint: checkpoint(100),
  });
  assert.deepEqual(counts(), { calls: 2, prompts: 2, prior: 0, seen: 0 }, 'a plain pass writes no re-read state');

  // The re-read from 0. The pass OBSERVES `msg_dropped` and `p_dropped` (their records are still in
  // the rewritten file) but the reading no longer emits either fact, so both are swept at EOF.
  // `msg_kept`/`p_kept` are nowhere in the file, so their ids are never observed and the facts stay
  // -- they are the usage a vendor rewrite would otherwise destroy.
  store.upsertBatch({
    file,
    calls: [makeDb.call({ call_key: 'claude:s-reread::msg_new', session_id: 's-reread', prompt_id: 'p_kept', output: 4 })],
    checkpoint: checkpoint(60),
    reset: true,
    observed: { responses: ['msg_dropped'], prompts: ['p_dropped'], toolUses: [] },
    final: true,
  });

  assert.deepEqual(
    store.db.prepare('SELECT call_key FROM usage_calls ORDER BY call_key').all().map((r) => r.call_key),
    ['claude:s-reread::msg_kept', 'claude:s-reread::msg_new'],
    'the observed-but-unemitted call is gone; the call whose row the vendor removed is kept',
  );
  assert.deepEqual(
    store.db.prepare('SELECT prompt_id FROM usage_prompts ORDER BY prompt_id').all().map((r) => r.prompt_id),
    ['p_kept'],
    'same rule for prompts',
  );
  // The deleted call's session was re-derived (its rollup row is gone), and the stored rollup still
  // equals an independent GROUP BY of what is left.
  assert.deepEqual(makeDb.storedRollup(store.db, ['s-reread']), makeDb.freshRollup(store.db, ['s-reread']));
  // No re-read state outlives the pass.
  assert.deepEqual(counts(), { calls: 2, prompts: 1, prior: 0, seen: 0 });
});

S.test('a prior call whose key carries no derivable vendor id is swept at EOF', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const file = { source_path: '/tmp/x/legacy-keys.jsonl', provider: 'claude', session_id: 's-legacy', agent_id: '' };
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 4 });

  // A key form an OLDER writer produced (`claude-tc:<session>:<byte offset>`): it says nothing about
  // which vendor row the fact came from, so nothing can prove the row is gone.
  store.upsertBatch({
    file,
    calls: [
      makeDb.call({ call_key: 'claude-tc:s-legacy:100', session_id: 's-legacy', output: 4 }),
      makeDb.call({ call_key: 'claude:s-legacy::msg_live', session_id: 's-legacy', output: 5 }),
    ],
    checkpoint: checkpoint(50),
  });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 2);

  store.upsertBatch({
    file,
    checkpoint: checkpoint(20),
    reset: true,
    observed: { responses: [], prompts: [], toolUses: [] },
    final: true,
  });

  assert.deepEqual(
    store.db.prepare('SELECT call_key FROM usage_calls ORDER BY call_key').all().map((r) => r.call_key),
    ['claude:s-legacy::msg_live'],
    'the legacy key is swept, while an unobserved current-form key is kept',
  );
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior').get().n, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_seen').get().n, 0);
  assert.deepEqual(makeDb.storedRollup(store.db, ['s-legacy']), makeDb.freshRollup(store.db, ['s-legacy']));
});

S.test('a re-read that never reaches EOF deletes nothing and leaves the snapshot for the next slice', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const file = { source_path: '/tmp/x/sliced.jsonl', provider: 'claude', session_id: 's-sliced', agent_id: '' };
  const checkpoint = (offset, status = 'pending') => ({ read_offset: offset, size_seen: 40, parser_version: 4, status });

  store.upsertBatch({
    file,
    calls: [makeDb.call({ call_key: 'claude:s-sliced::msg_a', session_id: 's-sliced', output: 1 })],
    prompts: [makeDb.prompt({ session_id: 's-sliced', prompt_id: 'p_a', ts: 1 })],
    checkpoint: checkpoint(10, 'current'),
  });

  // Slice 1 of the re-read: it re-emits nothing, observes `msg_a`'s row, and does NOT reach EOF.
  store.upsertBatch({
    file,
    checkpoint: checkpoint(20),
    reset: true,
    observed: { responses: ['msg_a'], prompts: ['p_a'], toolUses: [] },
    final: false,
  });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 1, 'no slice before EOF deletes');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompts').get().n, 1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior').get().n, 2, 'the snapshot is still there');
  // The observations made mid-pass are already recorded (they are what EOF will decide on).
  assert.deepEqual(
    store.db.prepare('SELECT vendor_id FROM usage_reread_seen ORDER BY vendor_id').all().map((r) => r.vendor_id),
    ['msg_a', 'p_a'],
  );

  // Slice 2 re-emits both facts: they leave the snapshot, so EOF has nothing to sweep.
  store.upsertBatch({
    file,
    calls: [makeDb.call({ call_key: 'claude:s-sliced::msg_a', session_id: 's-sliced', output: 1 })],
    prompts: [makeDb.prompt({ session_id: 's-sliced', prompt_id: 'p_a', ts: 1 })],
    checkpoint: checkpoint(40, 'current'),
    observed: { responses: ['msg_a'], prompts: ['p_a'], toolUses: [] },
    final: true,
  });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompts').get().n, 1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior').get().n, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_seen').get().n, 0);

  // A re-read that RESTARTS clears the observations the interrupted attempt made but keeps the
  // snapshot (INSERT OR IGNORE), so the ids of the abandoned pass can never license a delete.
  store.upsertBatch({
    file,
    checkpoint: checkpoint(5),
    reset: true,
    observed: { responses: [], prompts: [], toolUses: [] },
    final: false,
  });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior').get().n, 2, 'the snapshot survives (one call, one prompt)');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_seen').get().n, 0, 'the observations start over');

  // The restarted pass re-emits the call and reaches EOF: nothing is swept, and the scratch tables
  // are cleared for the file.
  store.upsertBatch({
    file,
    calls: [makeDb.call({ call_key: 'claude:s-sliced::msg_a', session_id: 's-sliced', output: 1 })],
    checkpoint: checkpoint(40, 'current'),
    observed: { responses: ['msg_a'], prompts: [], toolUses: [] },
    final: true,
  });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior').get().n, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_seen').get().n, 0);
  assert.deepEqual(makeDb.storedRollup(store.db, ['s-sliced']), makeDb.freshRollup(store.db, ['s-sliced']));
});

S.test('the EOF sweep never deletes a fact another source file now owns', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 4 });
  // F is the file being re-read; G is the `.jsonl.bak` sibling (or any other source) that writes
  // the SAME call key while F's pass is in flight.
  const fileF = { source_path: '/tmp/x/rewrite-f.jsonl', provider: 'claude', session_id: 's-f', agent_id: '' };
  const fileG = { source_path: '/tmp/x/rewrite-f.jsonl.bak', provider: 'claude', session_id: 's-f', agent_id: '' };
  const callKey = 'claude:s:a:msg_x';

  // F writes the call, then starts re-reading from 0. The reset slice changes NOTHING: it snapshots
  // the fact key into `usage_reread_prior` and records the ids it observed.
  store.upsertBatch({
    file: fileF,
    calls: [makeDb.call({ call_key: callKey, session_id: 's-f', output: 2 })],
    checkpoint: checkpoint(10),
  });
  const fileIdF = store.getFile(fileF.source_path).file_id;
  store.upsertBatch({
    file: fileF,
    checkpoint: checkpoint(20),
    reset: true,
    observed: { responses: ['msg_x'], prompts: [], toolUses: [] },
    final: false,
  });
  assert.equal(store.getFile(fileF.source_path).file_id, fileIdF, 'the snapshot is keyed by F');
  assert.equal(
    store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior WHERE file_id = ? AND kind = ?').get(fileIdF, 'call').n,
    1,
    'F snapshotted the call it wrote',
  );
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 1, 'no slice before EOF deletes');

  // G upserts the same key with a LARGER output, so the row really changes and the store's own
  // upsert REWRITES `source_file_id` to G (`source_file_id = excluded.source_file_id`). No direct
  // UPDATE is needed to move the ownership.
  store.upsertBatch({
    file: fileG,
    calls: [makeDb.call({ call_key: callKey, session_id: 's-f', output: 9 })],
    checkpoint: checkpoint(10),
  });
  const fileIdG = store.getFile(fileG.source_path).file_id;
  assert.notEqual(fileIdG, fileIdF);
  const owned = store.db.prepare('SELECT source_file_id, output FROM usage_calls WHERE call_key = ?').get(callKey);
  assert.equal(owned.source_file_id, fileIdG, 'the normal upsert moved the row to G');
  assert.equal(owned.output, 9);

  // F's final slice: `msg_x` was OBSERVED and F never re-emitted it, so the snapshot marks it
  // doomed -- but the row now belongs to G, and a delete by key alone would destroy G's fact.
  store.upsertBatch({
    file: fileF,
    checkpoint: checkpoint(30),
    observed: { responses: ['msg_x'], prompts: [], toolUses: [] },
    final: true,
  });

  assert.deepEqual(
    store.db.prepare('SELECT call_key, output, source_file_id FROM usage_calls WHERE call_key = ?').all(callKey),
    [{ call_key: callKey, output: 9, source_file_id: fileIdG }],
    "G's call survives F's sweep, untouched",
  );
  // The pass still cleared its own re-read state.
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior').get().n, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_seen').get().n, 0);
  // And the rollup still equals an independent recomputation of what is left.
  assert.deepEqual(makeDb.storedRollup(store.db, ['s-f']), makeDb.freshRollup(store.db, ['s-f']));
});

S.test('a Codex file never writes re-read state and keeps the eager source-scoped delete', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 4 });
  const file = { source_path: '/tmp/codex/rollout-reread.jsonl', provider: 'codex', session_id: 'sess-c', agent_id: 'thread-c' };

  store.upsertBatch({
    file,
    calls: [makeDb.call({ call_key: 'codex-tc:thread-c:100', provider: 'codex', session_id: 'sess-c', agent_id: 'thread-c', output: 1 })],
    checkpoint: checkpoint(100),
  });
  // Even a caller that hands over `observed`/`final` changes nothing for Codex: the reset deletes
  // this file's facts and re-writes them, exactly as before.
  store.upsertBatch({
    file,
    calls: [makeDb.call({ call_key: 'codex-tc:thread-c:200', provider: 'codex', session_id: 'sess-c', agent_id: 'thread-c', output: 2 })],
    checkpoint: checkpoint(50),
    reset: true,
    observed: { responses: ['codex-response-id'], prompts: ['codex-prompt-id'], toolUses: ['call_1'] },
    final: true,
  });

  assert.deepEqual(
    store.db.prepare('SELECT call_key FROM usage_calls ORDER BY call_key').all().map((r) => r.call_key),
    ['codex-tc:thread-c:200'],
  );
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior').get().n, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_seen').get().n, 0);
});

S.test('a source-scoped reset replaces exactly the edges that file wrote', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const other = { source_path: '/tmp/x/other.jsonl', provider: 'claude', session_id: 's-other', agent_id: '' };

  store.upsertBatch({
    file: S.FILE,
    delegations: [makeDb.edge({ call_id: 'toolu_1' }), makeDb.edge({ call_id: 'toolu_2', generation: 2 })],
  });
  store.upsertBatch({ file: other, delegations: [makeDb.edge({ session_id: 's-other', call_id: 'toolu_other' })] });
  const fileId = store.getFile(S.FILE.source_path).file_id;
  const rows = makeDb.delegationRows(store);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.filter((r) => r.source_file_id === fileId).map((r) => r.call_id), ['toolu_1', 'toolu_2']);

  // A re-read (parser-version or head change) replaces this source's edges rather than upserting
  // beside them, and the count does not grow. The old edges go because this pass
  // OBSERVED their vendor `tool_use` ids and no longer emits them.
  store.upsertBatch({
    file: S.FILE,
    delegations: [makeDb.edge({ call_id: 'toolu_3', generation: 5 })],
    reset: true,
    observed: { toolUses: ['toolu_1', 'toolu_2'] },
    final: true,
  });
  const after = makeDb.delegationRows(store);
  assert.equal(after.length, 2, 'one stale row per file is replaced, never accumulated');
  assert.deepEqual(after.filter((r) => r.source_file_id === fileId).map((r) => [r.call_id, r.generation]), [['toolu_3', 5]]);
  // Another source's edges are never touched by this file's reset.
  assert.deepEqual(after.filter((r) => r.source_file_id !== fileId).map((r) => r.call_id), ['toolu_other']);

  // Re-reading the SAME edge is idempotent (the primary key is the lead's own session + call id),
  // and a delegation write never advances the ledger revision: `INSERT OR REPLACE` reports a
  // change even for a byte-identical row, so counting it would make a no-op replay look like a
  // fact change to every reader of `revision`.
  const revision = store.revision();
  store.upsertBatch({ file: S.FILE, delegations: [makeDb.edge({ call_id: 'toolu_3', generation: 5 })] });
  assert.equal(makeDb.delegationRows(store).length, 2);
  assert.equal(store.revision(), revision, 'the row is re-written, the revision does not move');
  // The columns round-trip exactly as the parsers emit them.
  const [row] = makeDb.delegationRows(store).filter((r) => r.call_id === 'toolu_3');
  assert.deepEqual(row, {
    session_id: 's1', call_id: 'toolu_3', prompt_id: 'p-1', worker_ctm_session_id: WORKER_CTM_ID,
    generation: 5, tool: 'delegate', ts: 1000, source_file_id: fileId, line_offset: 5,
  });
  // A NULL prompt (a subagent-file edge) is stored as NULL, never coerced to a string.
  store.upsertBatch({ file: S.FILE, delegations: [makeDb.edge({ call_id: 'toolu_4', prompt_id: null })] });
  assert.equal(makeDb.delegationRows(store).find((r) => r.call_id === 'toolu_4').prompt_id, null);
});

S.test('a later auto-compaction summary never overwrites a stored human kind', () => {
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  const store = makeDb.open(makeDb.makeDbPath());
  // The real prompt lands first (its own drain) with the id the summary will reuse.
  store.upsertBatch({
    file: S.FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-brief', ts: 1000, preview: 'write the brief', text: 'write the brief', kind: 'human' })],
    checkpoint: checkpoint(10),
  });
  // The summary arrives in a LATER drain with the SAME promptId (claude-parse.js dedups ids only
  // within one drain, so nothing upstream prevents this).
  store.upsertBatch({ file: S.FILE, prompts: [makeDb.summaryRow('s1', 'p-brief')], checkpoint: checkpoint(20) });

  assert.equal(makeDb.kindOf(store, 's1', 'p-brief'), 'human', 'the originating row decides the kind');
});

S.test('the reverse arrival order settles on the same kind', () => {
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  const store = makeDb.open(makeDb.makeDbPath());
  store.upsertBatch({ file: S.FILE, prompts: [makeDb.summaryRow('s1', 'p-brief')], checkpoint: checkpoint(10) });
  store.upsertBatch({
    file: S.FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-brief', ts: 1000, preview: 'write the brief', text: 'write the brief', kind: 'human' })],
    checkpoint: checkpoint(20),
  });

  assert.equal(makeDb.kindOf(store, 's1', 'p-brief'), 'human', 'order-independent');
});

S.test('a distinct /compact prompt keeps its own kind, and other kinds still follow the incoming row', () => {
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  const store = makeDb.open(makeDb.makeDbPath());
  // A /compact the user actually typed owns its own id: it is a real compaction prompt, not a summary.
  store.upsertBatch({
    file: S.FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-compact', ts: 1000, preview: '/compact', text: '/compact', kind: 'compaction' })],
    checkpoint: checkpoint(10),
  });
  assert.equal(makeDb.kindOf(store, 's1', 'p-compact'), 'compaction');

  // Every OTHER kind transition still restates the incoming kind, exactly as before this fix.
  store.upsertBatch({
    file: S.FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-cmd', ts: 1000, preview: '/clear', text: '/clear', kind: 'human' })],
    checkpoint: checkpoint(20),
  });
  store.upsertBatch({
    file: S.FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-cmd', ts: 1000, preview: '/clear', text: '/clear', kind: 'command' })],
    checkpoint: checkpoint(30),
  });
  assert.equal(makeDb.kindOf(store, 's1', 'p-cmd'), 'command', 'a non-compaction kind transition is unchanged');

  // A compaction row that OWNS its id (a real boundary, no earlier row) is still stored as such.
  store.upsertBatch({
    file: S.FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-own', ts: 1000, preview: '/compact', text: '/compact', kind: 'compaction' })],
    checkpoint: checkpoint(40),
  });
  assert.equal(makeDb.kindOf(store, 's1', 'p-own'), 'compaction');
});