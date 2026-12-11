'use strict';
const S = require('../state');
const makeDb = require('../parts/01-make-db');
const assert = require('node:assert/strict');
const F5_NATIVE = '019f0001-1000-7000-8000-000000000000';



S.test('fix 2: count-only corrections land per column and never regress another count', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  const row = (over) => ({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-counts', input: 10, output: 100, cache_read: 10, cache_write_5m: 10, cache_write_1h: 10, reasoning: 10, ...over })],
    checkpoint: checkpoint(1),
  });

  store.upsertBatch(row({}));
  const before = store.revision();

  // SAME output, larger input: a count-only correction, which the old guard ignored entirely.
  store.upsertBatch(row({ input: 90 }));
  let stored = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-counts'").get();
  assert.equal(stored.input, 90, 'a count-only correction lands');
  assert.equal(stored.output, 100, 'and does not disturb the column it did not improve');
  assert.equal(store.revision(), before + 1, 'a count-only correction is a real fact change');

  // Bigger output but every other count missing/lower: the known counts survive.
  store.upsertBatch(row({ input: 1, output: 500, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0 }));
  stored = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-counts'").get();
  assert.equal(stored.output, 500);
  assert.equal(stored.input, 90, 'a bigger output never drags the other counts back down');
  assert.equal(stored.cache_read, 10);
  assert.equal(stored.cache_write_5m, 10);
  assert.equal(stored.cache_write_1h, 10);
  assert.equal(stored.reasoning, 10);

  // The same batch again is not a change.
  const settled = store.revision();
  store.upsertBatch(row({ input: 1, output: 500, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0 }));
  assert.equal(store.revision(), settled, 'a replayed snapshot set is a no-op');
});

// A `price` callback prices the MERGED stored fact -- never a smaller, model-less incoming
// snapshot -- and an identity whose two models disagree is left unpriced rather than labelled
// with one model and priced as the other.
S.test('fix 3: the price callback prices the merged stored fact, never the incoming snapshot', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const seen = [];
  const price = (row) => {
    seen.push({ call_key: row.call_key, model: row.model, input: row.input, output: row.output });
    return { cost_micros: row.output * 10, price_version: 'p-merged' };
  };
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });

  // Snapshot 1: the big snapshot, but the transcript has not named the model yet.
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-price-merge', model: null, input: 100, output: 50 })],
    checkpoint: checkpoint(1),
    price,
  });
  // Snapshot 2: a SMALLER snapshot that finally names the model (and carries its own price).
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-price-merge', model: 'glm-5-3', input: 5, output: 5, cost_micros: 999, price_version: 'incoming' })],
    checkpoint: checkpoint(2),
    price,
  });

  const merged = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-price-merge'").get();
  assert.equal(merged.output, 50, 'the stored output is the max');
  assert.equal(merged.model, 'glm-5-3');
  assert.deepEqual(
    seen[seen.length - 1],
    { call_key: 'k-price-merge', model: 'glm-5-3', input: 100, output: 50 },
    'the callback was given the merged fact, not the smaller incoming snapshot',
  );
  assert.equal(merged.cost_micros, 500, 'the cost describes the stored fact (50 output), not the 5 of the snapshot');
  assert.equal(merged.price_version, 'p-merged');
});

S.test('a conflicted identity is permanently unpriced, with the attempted version stamped', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const price = (row) => ({ cost_micros: row.output * 10, price_version: 'p-merged' });
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });

  // Two different models on one response identity: the row keeps the first label and is NEVER
  // priced, whichever snapshot arrives and whatever it supplies.
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-model-conflict', model: 'glm-5-3', output: 20 })],
    checkpoint: checkpoint(1),
    price,
  });
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-model-conflict', model: 'glm-5-2', output: 20, cost_micros: 777, price_version: 'incoming' })],
    checkpoint: checkpoint(2),
    price,
  });
  const conflicted = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-model-conflict'").get();
  assert.equal(conflicted.identity_conflict, 1);
  assert.equal(conflicted.model, 'glm-5-3', 'the first nonempty model is kept');
  assert.equal(conflicted.cost_micros, null, 'an identity whose models disagree is left unpriced');
  assert.equal(conflicted.price_version, 'p-merged', 'the attempted version is stamped, not nulled');
  const rollup = store.db.prepare('SELECT * FROM usage_rollup WHERE session_id = ?').get('s1');
  assert.equal(rollup.unpriced_calls, 1, 'the unpriced call is visible in the rollup');

  // A requestId-only disagreement is the SAME case: the identity is ambiguous, so the row stays
  // unpriced permanently (one model is not enough to call the response well identified).
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-req-conflict', model: 'glm-5-3', request_id: 'req-a', output: 30 })],
    checkpoint: checkpoint(3),
    price,
  });
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-req-conflict', model: 'glm-5-3', request_id: 'req-b', output: 30 })],
    checkpoint: checkpoint(4),
    price,
  });
  const requestOnly = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-req-conflict'").get();
  assert.equal(requestOnly.identity_conflict, 1);
  assert.equal(requestOnly.request_id, 'req-a');
  assert.equal(requestOnly.cost_micros, null, 'a request-id conflict is unpriced too');
  assert.equal(requestOnly.price_version, 'p-merged');
});

// The same rule WITHOUT a price callback: the caller's own numbers may not out-vote a conflict.
S.test('caller-supplied costs cannot price a conflicted row (insert and update)', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });

  // INSERT: the very first row for this key already declares the identity ambiguous.
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-insert-conflict', model: 'glm-5-3', output: 20, identity_conflict: 1, cost_micros: 777, price_version: 'p-attempt' })],
    checkpoint: checkpoint(1),
  });
  const inserted = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-insert-conflict'").get();
  assert.equal(inserted.identity_conflict, 1);
  assert.equal(inserted.cost_micros, null, 'a conflicted INSERT stores no cost');
  assert.equal(inserted.price_version, 'p-attempt', 'the attempted version survives');

  // UPDATE: the stored row is priced and NOT yet conflicted; the incoming row is the parser's
  // own merged one (same first model/request, SMALLER output, flag already set). The flag must be
  // recorded and the old price must NOT survive beside it.
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-update-conflict', model: 'glm-5-3', output: 20, cost_micros: 500, price_version: 'p-old' })],
    checkpoint: checkpoint(2),
  });
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-update-conflict', model: 'glm-5-3', output: 10, identity_conflict: 1, cost_micros: 900, price_version: 'p-new-attempt' })],
    checkpoint: checkpoint(3),
  });
  const updated = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-update-conflict'").get();
  assert.equal(updated.identity_conflict, 1, 'the incoming flag is recorded');
  assert.equal(updated.output, 20, 'the counts still merge upward only');
  assert.equal(updated.cost_micros, null, 'the old price does not survive the conflict');
  assert.equal(updated.price_version, 'p-new-attempt');
});

S.test('fix 5: re-observing an already-recorded conflict does not advance the revision', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  const first = makeDb.call({ call_key: 'k-conflict', model: 'glm-5-3', request_id: 'req-a', output: 10 });
  const conflicting = makeDb.call({ call_key: 'k-conflict', model: 'glm-5-3', request_id: 'req-b', output: 10 });

  store.upsertBatch({ file: S.FILE, calls: [first], checkpoint: checkpoint(1) });
  const afterFirst = store.revision();
  store.upsertBatch({ file: S.FILE, calls: [conflicting], checkpoint: checkpoint(2) });
  assert.equal(store.revision(), afterFirst + 1, 'recording the conflict is the change');
  assert.equal(store.db.prepare("SELECT identity_conflict FROM usage_calls WHERE call_key = 'k-conflict'").get().identity_conflict, 1);

  // The same conflicting row replayed three times: the flag is already set, nothing changed.
  const settled = store.revision();
  for (let pass = 0; pass < 3; pass += 1) {
    store.upsertBatch({ file: S.FILE, calls: [conflicting], checkpoint: checkpoint(3 + pass) });
  }
  assert.equal(store.revision(), settled, 'a replayed conflict is not a change');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 1, 'and never a second response');
});

// ---- a legacy NULL-preview redaction survives a source reset via a durable tombstone ----------

S.test('fix 1: a legacy NULL-preview redaction survives a source reset via a durable tombstone', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });

  // The file's first read stores the prompt; a legacy redaction (bare NULL preview, no
  // tombstone row) then hides its text, and a later read fills the provenance columns.
  store.upsertBatch({
    file: S.PURGE_FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-legacy-null', preview: 'a prompt', text: 'a prompt' })],
    checkpoint: checkpoint(10),
  });
  store.db.prepare("UPDATE usage_prompts SET preview = NULL, text = NULL WHERE prompt_id = 'p-legacy-null'").run();
  store.upsertBatch({
    file: S.PURGE_FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-legacy-null', preview: 'a prompt', text: 'a prompt', provider_message_digest: 'digest-legacy', line_offset: 42 })],
    checkpoint: checkpoint(20),
  });

  // The provenance fill worked, and the redaction still holds.
  const filled = store.db.prepare("SELECT * FROM usage_prompts WHERE prompt_id = 'p-legacy-null'").get();
  assert.equal(filled.provider_message_digest, 'digest-legacy');
  assert.equal(filled.text, null, 'a bare NULL preview is never re-filled');
  assert.equal(store.isPromptPurged('s1', 'p-legacy-null'), false, 'a bare NULL preview is not yet a tombstone');

  // Now the SOURCE is re-read from 0: the reset must not lose the redaction with the row.
  // The row is no longer deleted at all -- the record is still in the file (this pass
  // observes its id) and the reading re-emits it -- so the redaction is held by the row itself, and
  // a bare NULL preview is never re-filled (see the upsert's preview CASE).
  store.upsertBatch({
    file: S.PURGE_FILE,
    prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-legacy-null', preview: 'a prompt', text: 'a prompt' })],
    checkpoint: checkpoint(10),
    reset: true,
    observed: { prompts: ['p-legacy-null'] },
    final: true,
  });

  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM usage_prompt_purges WHERE session_id = 's1' AND prompt_id = 'p-legacy-null'").get().n,
    0,
    'a surviving row needs no tombstone: the redaction is the row it never refills',
  );
  const replayed = store.db.prepare("SELECT * FROM usage_prompts WHERE prompt_id = 'p-legacy-null'").get();
  assert.ok(replayed, 'the fact the vendor still has is kept');
  assert.equal(replayed.preview, null);
  assert.equal(replayed.text, null, 'the reset+replay did not resurrect the redacted text');
});

S.test('fix 2: no snapshot and no reprice pass can price a conflicted identity', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  // A pricer is bound to the rate rows it was built from, so it reports THAT version. A pass run
  // at version V is therefore driven by a pricer that returns V -- the store must store what the
  // pricer actually returned, never the pass's own argument.
  const priceWith = (version) => (row) => ({ cost_micros: row.output * 10, price_version: version });
  const price = priceWith('p-new');

  // A: the first model. B: a different model on the same identity -> flagged, unpriced.
  store.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'k-mc', model: 'glm-5-3', output: 20 })], checkpoint: checkpoint(1), price });
  store.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'k-mc', model: 'glm-5-2', output: 20 })], checkpoint: checkpoint(2), price });
  let row = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-mc'").get();
  assert.equal(row.identity_conflict, 1);
  assert.equal(row.cost_micros, null, 'a conflicted identity is unpriced');
  assert.equal(row.price_version, 'p-new', 'the attempted price version is stamped (no infinite repricing)');

  // C: a later snapshot MATCHING the first model. It must not restore a price.
  store.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'k-mc', model: 'glm-5-3', output: 20 })], checkpoint: checkpoint(3), price });
  row = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-mc'").get();
  assert.equal(row.identity_conflict, 1, 'the flag is preserved');
  assert.equal(row.cost_micros, null, 'a matching snapshot never restores a price');

  // ... and neither may the reprice pass, which is the other writer of cost facts. The pass runs
  // at 'p-newer' with the pricer that version belongs to.
  const repriced = store.repriceBatch({ version: 'p-newer', limit: 100, priceFn: priceWith('p-newer') });
  assert.ok(repriced.updated >= 1, 'the reprice pass visited the row');
  row = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-mc'").get();
  assert.equal(row.cost_micros, null, 'the reprice pass leaves a conflicted identity unpriced');
  assert.equal(row.price_version, 'p-newer', 'the stored version is the one the pricer returned for that pass');

  // A requestId-only conflict is the same case: one model, two request ids, still unpriced.
  store.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'k-rc', model: 'glm-5-3', request_id: 'req-a', output: 30 })], checkpoint: checkpoint(4), price });
  store.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'k-rc', model: 'glm-5-3', request_id: 'req-b', output: 30 })], checkpoint: checkpoint(5), price });
  store.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'k-rc', model: 'glm-5-3', request_id: 'req-a', output: 30 })], checkpoint: checkpoint(6), price });
  row = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-rc'").get();
  assert.equal(row.identity_conflict, 1);
  assert.equal(row.request_id, 'req-a');
  assert.equal(row.cost_micros, null, 'a request-id conflict is unpriced too');
  const afterReprice = store.repriceBatch({ version: 'p-final', limit: 100, priceFn: priceWith('p-final') });
  assert.ok(afterReprice.updated >= 1);
  assert.equal(store.db.prepare("SELECT cost_micros FROM usage_calls WHERE call_key = 'k-rc'").get().cost_micros, null);
});

S.test('fix 3: an incoming identity_conflict flag is a transition the WHERE must honor', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });

  // The parser's own drain window saw both snapshots, so the row it hands over already carries
  // the flag -- with the FIRST model/request and counts equal to what is stored.
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-drain', model: 'glm-5-3', request_id: 'req-a', output: 10, identity_conflict: 0 })],
    checkpoint: checkpoint(1),
  });
  const before = store.revision();
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-drain', model: 'glm-5-3', request_id: 'req-a', output: 10, identity_conflict: 1 })],
    checkpoint: checkpoint(2),
  });

  const row = store.db.prepare("SELECT * FROM usage_calls WHERE call_key = 'k-drain'").get();
  assert.equal(row.identity_conflict, 1, 'the incoming flag transition is recorded');
  assert.equal(row.model, 'glm-5-3');
  assert.equal(row.request_id, 'req-a');
  assert.equal(store.revision(), before + 1, 'recording the flag is a change');

  // ... and repeating it is not.
  const settled = store.revision();
  store.upsertBatch({
    file: S.FILE,
    calls: [makeDb.call({ call_key: 'k-drain', model: 'glm-5-3', request_id: 'req-a', output: 10, identity_conflict: 1 })],
    checkpoint: checkpoint(3),
  });
  assert.equal(store.revision(), settled);
});

S.test('fix 5: resetting a spawn-only source re-derives the sessions its spawn attributed', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  const sessionId = 'sid-spawn';
  const fileA = { source_path: '/tmp/x/a-main.jsonl', provider: 'claude', session_id: sessionId, agent_id: '' };
  const fileB = { source_path: '/tmp/x/b-sub.jsonl', provider: 'claude', session_id: sessionId, agent_id: 'sub1' };

  // A writes ONLY the spawn (the main file's Agent tool_use); B carries the subagent's call.
  store.upsertBatch({
    file: fileA,
    spawns: [{ session_id: sessionId, tool_use_id: 'T-1', prompt_id: 'p-human' }],
    prompts: [makeDb.prompt({ session_id: sessionId, prompt_id: 'p-human' })],
    checkpoint: checkpoint(10),
  });
  store.upsertBatch({
    file: fileB,
    calls: [makeDb.call({ call_key: 'sub-call', session_id: sessionId, agent_id: 'sub1', prompt_id: null, output: 3 })],
    agents: [{ session_id: sessionId, agent_id: 'sub1', parent_tool_use_id: 'T-1', agent_type: 'Explore' }],
    checkpoint: checkpoint(10),
  });
  assert.equal(
    store.db.prepare('SELECT prompt_id FROM usage_rollup WHERE session_id = ? AND agent_id = ?').get(sessionId, 'sub1').prompt_id,
    'p-human',
    'the subagent call is attributed through the spawn',
  );

  // A is re-read from 0 under a reading that no longer records the Agent tool_use, while the
  // vendor's `tool_use` block is still in the file (its id is observed) -- so the spawn goes, and
  // the subagent call loses its attribution. The rollup must be re-derived even though A wrote no
  // call of its own (the doomed spawn's session rides its own fact key into sessionSet).
  store.upsertBatch({ file: fileA, checkpoint: checkpoint(10), reset: true, observed: { toolUses: ['T-1'] }, final: true });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_spawns').get().n, 0, 'the spawn is gone');
  assert.equal(
    store.db.prepare('SELECT prompt_id FROM usage_rollup WHERE session_id = ? AND agent_id = ?').get(sessionId, 'sub1').prompt_id,
    '',
    'the subagent call is no longer attributed to the spawn prompt',
  );
  assert.deepEqual(makeDb.storedRollup(store.db, [sessionId]), makeDb.freshRollup(store.db, [sessionId]));
});

S.test('fix 5: the agent-row deletion is counted and re-derives its session', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  const file = { source_path: '/tmp/x/codex.jsonl', provider: 'codex', session_id: 'sess-a', agent_id: 'thread-a' };

  store.upsertBatch({
    file,
    agents: [{ session_id: 'sess-a', agent_id: 'thread-a', agent_type: 'old' }],
    checkpoint: checkpoint(10),
  });
  const before = store.revision();
  store.upsertBatch({
    file: { ...file, agent_id: '' },
    agents: [{ session_id: 'sess-a', agent_id: 'thread-b', agent_type: 'new' }],
    checkpoint: checkpoint(20),
    reset: true,
  });
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM usage_agents WHERE agent_id = 'thread-a'").get().n, 0);
  assert.ok(store.revision() > before, 'dropping the stale agent row is a fact change');
});

S.test('fix 6: the reported row is owned by the source whose numbers won', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  const fileA = { source_path: '/tmp/x/rep-a.jsonl', provider: 'claude', session_id: 's-rep', agent_id: '' };
  const fileB = { source_path: '/tmp/x/rep-b.jsonl', provider: 'claude', session_id: 's-rep', agent_id: '' };
  // A cost-state row carries no timestamp in the real transcript: neither the schema nor the
  // fixture invents one.
  const reported = (cost, offset) => ({ session_id: 's-rep', total_cost_usd: cost, model_usage_json: '{}', observed_line_offset: offset });

  store.upsertBatch({ file: fileA, reported: reported(1, 10), checkpoint: checkpoint(10) });
  const ownerAfterA = store.db.prepare("SELECT source_file_id FROM usage_session_reported WHERE session_id = 's-rep'").get().source_file_id;
  assert.equal(ownerAfterA, store.getFile(fileA.source_path).file_id);

  // B wins the higher offset: it now owns the row (not just its numbers).
  store.upsertBatch({ file: fileB, reported: reported(2, 20), checkpoint: checkpoint(20) });
  const ownerAfterB = store.db.prepare("SELECT source_file_id FROM usage_session_reported WHERE session_id = 's-rep'").get().source_file_id;
  assert.equal(ownerAfterB, store.getFile(fileB.source_path).file_id, 'the winner owns the row');
  assert.equal(store.db.prepare("SELECT total_cost_usd FROM usage_session_reported WHERE session_id = 's-rep'").get().total_cost_usd, 2);

  // Resetting A must NOT clear those facts: A no longer owns the row (a COALESCE owner would
  // have let A's reset destroy B's numbers).
  store.upsertBatch({ file: fileA, checkpoint: checkpoint(10), reset: true });
  const row = store.db.prepare("SELECT * FROM usage_session_reported WHERE session_id = 's-rep'").get();
  assert.ok(row, "resetting A left B's reported row alone");
  assert.equal(row.total_cost_usd, 2);
  assert.equal(row.source_file_id, store.getFile(fileB.source_path).file_id);

  // B's own reset is what replaces it.
  store.upsertBatch({ file: fileB, checkpoint: checkpoint(20), reset: true });
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM usage_session_reported WHERE session_id = 's-rep'").get().n,
    0,
    "B's reset clears B's facts",
  );
});

S.test('fix 7: every source uuid of one preferred prompt id is kept as an alias', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, parser_version: 3 });
  const fileA = { source_path: '/tmp/x/alias-a.jsonl', provider: 'claude', session_id: 's-al', agent_id: '' };
  const fileB = { source_path: '/tmp/x/alias-b.jsonl', provider: 'claude', session_id: 's-al', agent_id: '' };
  const alias = (digest, offset) => ({ session_id: 's-al', prompt_id: 'p-shared', provider_message_digest: digest, line_offset: offset });

  // Two DISTINCT source uuids behind one preferred prompt id, from one source...
  store.upsertBatch({
    file: fileA,
    prompts: [makeDb.prompt({ session_id: 's-al', prompt_id: 'p-shared', preview: 'first', provider_message_digest: 'digest-1', line_offset: 1 })],
    aliases: [alias('digest-1', 1), alias('digest-2', 2)],
    checkpoint: checkpoint(10),
  });
  let digests = store.db
    .prepare("SELECT provider_message_digest FROM usage_prompt_aliases WHERE session_id = 's-al' ORDER BY 1")
    .all()
    .map((r) => r.provider_message_digest);
  assert.deepEqual(digests, ['digest-1', 'digest-2'], 'the second source uuid is not discarded');
  // The singular compatibility field still names one of them.
  assert.equal(store.db.prepare("SELECT provider_message_digest FROM usage_prompts WHERE prompt_id = 'p-shared'").get().provider_message_digest, 'digest-1');

  // ... and another source's alias for the same identity is kept beside it.
  store.upsertBatch({ file: fileB, aliases: [alias('digest-3', 5)], checkpoint: checkpoint(10) });
  digests = store.db
    .prepare("SELECT provider_message_digest FROM usage_prompt_aliases WHERE session_id = 's-al' ORDER BY 1")
    .all()
    .map((r) => r.provider_message_digest);
  assert.deepEqual(digests, ['digest-1', 'digest-2', 'digest-3']);

  // A LATER DRAIN of A re-emits the prompt row (prompt rows are per-drain) with a third digest.
  // The store keeps ONE row for the preferred id and adds the alias -- the parser is not what
  // dedups across drains.
  store.upsertBatch({
    file: fileA,
    prompts: [makeDb.prompt({ session_id: 's-al', prompt_id: 'p-shared', preview: 'first', provider_message_digest: 'digest-4', line_offset: 9 })],
    aliases: [alias('digest-4', 9)],
    checkpoint: checkpoint(12),
  });
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM usage_prompts WHERE session_id = 's-al' AND prompt_id = 'p-shared'").get().n,
    1,
    'one durable prompt row, however many drains saw it',
  );
  assert.equal(
    store.db.prepare("SELECT provider_message_digest FROM usage_prompts WHERE session_id = 's-al' AND prompt_id = 'p-shared'").get().provider_message_digest,
    'digest-1',
    'the singular compatibility field keeps the first identity',
  );
  digests = store.db
    .prepare("SELECT provider_message_digest FROM usage_prompt_aliases WHERE session_id = 's-al' ORDER BY 1")
    .all()
    .map((r) => r.provider_message_digest);
  assert.deepEqual(digests, ['digest-1', 'digest-2', 'digest-3', 'digest-4'], 'every alias of the row is kept');

  // A re-read of A is a no-op (the alias key includes the source file).
  const before = store.revision();
  store.upsertBatch({
    file: fileA,
    prompts: [makeDb.prompt({ session_id: 's-al', prompt_id: 'p-shared', preview: 'first', provider_message_digest: 'digest-1', line_offset: 1 })],
    aliases: [alias('digest-1', 1), alias('digest-2', 2)],
    checkpoint: checkpoint(20),
  });
  assert.equal(store.revision(), before, 'a re-read adds no alias');

  // A is re-read from 0 and, on this pass, no longer emits these aliases: the source still carries
  // the `p-shared` record (its id is observed), so A's aliases are swept -- and B's, which A's
  // snapshot never contained, stay exactly where they were.
  store.upsertBatch({ file: fileA, checkpoint: checkpoint(20), reset: true, observed: { prompts: ['p-shared'] }, final: true });
  digests = store.db
    .prepare("SELECT provider_message_digest FROM usage_prompt_aliases WHERE session_id = 's-al' ORDER BY 1")
    .all()
    .map((r) => r.provider_message_digest);
  assert.deepEqual(digests, ['digest-3'], "A's aliases are replaced, B's alias is untouched");
});

S.test('schema4 converges from schema3 and persists task and full prompt evidence columns', () => {
  const dbPath = makeDb.makeDbPath();
  const first = makeDb.open(dbPath);
  first.db.exec('DROP TABLE usage_task_turns; DROP TABLE usage_task_sessions');
  first.db.exec('ALTER TABLE usage_prompts DROP COLUMN source_event_digest; ALTER TABLE usage_prompts DROP COLUMN content_fingerprint');
  first.db.pragma('user_version = 3');
  first.close();
  const store = makeDb.open(dbPath);
  // The ladder ends at whatever the CURRENT version is (v5 since the native-turn column landed);
  // the migration assertions below are what proves this file really converged from v3.
  assert.equal(store.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);
  assert.ok(store.db.prepare('PRAGMA table_info(usage_prompts)').all().some((row) => row.name === 'content_fingerprint'));
  assert.ok(store.db.prepare('PRAGMA table_info(usage_task_turns)').all().some((row) => row.name === 'judge_context_fingerprint'));
  assert.ok(store.db.prepare('PRAGMA table_info(usage_prompts)').all().some((row) => row.name === 'native_turn_id'),
    'the v5 step also ran on a v3 file');
  const snapshot = makeDb.taskSnapshot([makeDb.taskTurn('a'), makeDb.taskTurn('b')]);
  assert.equal(store.applyTaskSnapshot(snapshot).changed, true);
  const revision = store.revision();
  assert.equal(store.applyTaskSnapshot(snapshot).changed, false);
  assert.equal(store.revision(), revision);
  assert.equal(store.applyTaskSnapshot({ ...snapshot, ledger_revision: 10 }).changed, false, 'observation-only revision cannot self-trigger');
  assert.throws(() => store.applyTaskSnapshot({ ...snapshot, canonical_generation: 0, ledger_revision: 11 }), { code: 'stale_snapshot', status: 409 });
  assert.throws(() => store.applyTaskSnapshot({ ...snapshot, canonical_generation: 2, ledger_revision: 9 }), { code: 'stale_snapshot', status: 409 });
});

// The native turn id is a nullable prompt fact, added by its own idempotent step and
// filled FORWARD by the prompt upsert -- a later reading never re-points a row that already
// carries one (the same rule the other provenance columns follow).
S.test('schema5 converges from schema4 and never re-points an existing native turn id', () => {
  const dbPath = makeDb.makeDbPath();
  const first = makeDb.open(dbPath);
  first.db.exec('ALTER TABLE usage_prompts DROP COLUMN native_turn_id');
  first.db.pragma('user_version = 4');
  first.close();

  const store = S.openUsageLedger(dbPath);
  S.STORES.push(store);
  assert.equal(store.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);
  assert.ok(
    store.db.prepare('PRAGMA table_info(usage_prompts)').all().some((row) => row.name === 'native_turn_id'),
    'the migration adds usage_prompts.native_turn_id',
  );

  const nativeOf = (promptId) => store.db
    .prepare('SELECT native_turn_id FROM usage_prompts WHERE session_id = ? AND prompt_id = ?')
    .get('s1', promptId)?.native_turn_id ?? null;
  store.upsertBatch({ file: S.FILE, prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-native', preview: 'q', text: 'q' })] });
  assert.equal(nativeOf('p-native'), null, 'a reading that names no native turn leaves the column empty');
  store.upsertBatch({ file: S.FILE, prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-native', native_turn_id: 'turn-1' })] });
  assert.equal(nativeOf('p-native'), 'turn-1', 'a later reading fills the absent fact forward');
  store.upsertBatch({ file: S.FILE, prompts: [makeDb.prompt({ session_id: 's1', prompt_id: 'p-native', native_turn_id: 'turn-2' })] });
  assert.equal(nativeOf('p-native'), 'turn-1', 'an already-recorded native turn id is never re-pointed');
});

// A call row is keyed by its RESPONSE and its prompt_id is first-nonempty-wins,
// so a copied history block can leave an OLD NATIVE correlation on a row another file owns. The
// refinement to the exact per-event fact is proof-gated: the incoming id must BE the event id of a
// prompt fact whose native turn is exactly the id the row already holds.

S.F5_EVENT = `codex-prompt:${'a'.repeat(64)}`;
S.F5_FILE_A = { source_path: '/tmp/x/fork-parent.jsonl', provider: 'codex', session_id: 'sess-root', agent_id: '' };
S.F5_FILE_B = { source_path: '/tmp/x/rollout-authoritative.jsonl', provider: 'codex', session_id: 'sess-root', agent_id: '' };
S.f5Checkpoint = (offset) => ({ read_offset: offset, size_seen: offset, status: 'current', parser_version: 5 });

S.test('a proven native-to-event refinement lands once, refreshes the rollup and is idempotent', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  // The copied-history file wrote the response first, carrying the PARENT's native turn id.
  store.upsertBatch({ file: S.F5_FILE_A, calls: [makeDb.f5Call({ prompt_id: F5_NATIVE })], checkpoint: S.f5Checkpoint(10) });

  // The authoritative source replays the SAME response with the exact per-event prompt id, plus
  // the fact that proves both identities describe one event.
  const prompts = [makeDb.f5Prompt(S.F5_EVENT, 'a'.repeat(64), F5_NATIVE)];
  store.upsertBatch({ file: S.F5_FILE_B, calls: [makeDb.f5Call({ prompt_id: S.F5_EVENT })], prompts, checkpoint: S.f5Checkpoint(20) });

  const rows = store.db.prepare('SELECT call_key, prompt_id, input, output FROM usage_calls').all();
  assert.equal(rows.length, 1, 'the response identity is still one call');
  assert.equal(rows[0].prompt_id, S.F5_EVENT, 'the old native correlation was refined to the exact event fact');
  assert.equal(rows[0].input, 10, 'a refinement changes identity only, never the counts');
  assert.equal(rows[0].output, 5);
  // The rollup keys on prompt_id, so it must have moved with the refinement -- and still equal an
  // independent recomputation over the calls.
  assert.deepEqual(makeDb.storedRollup(store.db, ['sess-root']).map((row) => row.prompt_id), [S.F5_EVENT]);
  assert.deepEqual(makeDb.storedRollup(store.db, ['sess-root']), makeDb.freshRollup(store.db, ['sess-root']));
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 1, 'no duplicate call row');
  assert.equal(store.db.prepare('SELECT sum(input + output) AS n FROM usage_calls').get().n, 15, 'tokens counted once');

  // A second identical replay writes nothing: the refinement cannot churn the revision.
  const revision = store.revision();
  store.upsertBatch({ file: S.F5_FILE_B, calls: [makeDb.f5Call({ prompt_id: S.F5_EVENT })], prompts, checkpoint: S.f5Checkpoint(20) });
  assert.equal(store.revision(), revision, 'a replay of the refinement is a no-op');
});

S.test('a refinement needs its proof; a first event identity is never overwritten', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const firstEvent = `codex-prompt:${'b'.repeat(64)}`;
  const otherEvent = `codex-prompt:${'c'.repeat(64)}`;
  store.upsertBatch({ file: S.F5_FILE_A, calls: [makeDb.f5Call({ prompt_id: firstEvent })],
    prompts: [makeDb.f5Prompt(firstEvent, 'b'.repeat(64), F5_NATIVE)], checkpoint: S.f5Checkpoint(10) });

  // A DIFFERENT event id for the same response is not proof of anything: first event identity wins.
  store.upsertBatch({ file: S.F5_FILE_B, calls: [makeDb.f5Call({ prompt_id: otherEvent })],
    prompts: [makeDb.f5Prompt(otherEvent, 'c'.repeat(64), F5_NATIVE)], checkpoint: S.f5Checkpoint(20) });
  assert.equal(store.db.prepare('SELECT prompt_id FROM usage_calls').get().prompt_id, firstEvent);

  // No fact at all: the native id stays (never replaced without proof).
  const store2 = makeDb.open(makeDb.makeDbPath());
  store2.upsertBatch({ file: S.F5_FILE_A, calls: [makeDb.f5Call({ prompt_id: F5_NATIVE })], checkpoint: S.f5Checkpoint(10) });
  store2.upsertBatch({ file: S.F5_FILE_B, calls: [makeDb.f5Call({ prompt_id: `codex-prompt:${'e'.repeat(64)}` })], checkpoint: S.f5Checkpoint(20) });
  assert.equal(store2.db.prepare('SELECT prompt_id FROM usage_calls').get().prompt_id, F5_NATIVE,
    'without an exact prompt fact the native correlation is left alone');

  // The fact exists but its native turn is a DIFFERENT turn: the stored id is not what this fact
  // refines, so nothing moves.
  const store3 = makeDb.open(makeDb.makeDbPath());
  store3.upsertBatch({ file: S.F5_FILE_A, calls: [makeDb.f5Call({ prompt_id: F5_NATIVE })], checkpoint: S.f5Checkpoint(10) });
  store3.upsertBatch({ file: S.F5_FILE_B, calls: [makeDb.f5Call({ prompt_id: S.F5_EVENT })],
    prompts: [makeDb.f5Prompt(S.F5_EVENT, 'a'.repeat(64), '019f0009-1000-7000-8000-000000000000')], checkpoint: S.f5Checkpoint(20) });
  assert.equal(store3.db.prepare('SELECT prompt_id FROM usage_calls').get().prompt_id, F5_NATIVE);

  // A declared identity conflict is never silently resolved by a refinement.
  const store4 = makeDb.open(makeDb.makeDbPath());
  store4.upsertBatch({ file: S.F5_FILE_A,
    calls: [makeDb.f5Call({ prompt_id: F5_NATIVE }), makeDb.f5Call({ prompt_id: F5_NATIVE, request_id: 'req-a', model: 'm-a' })],
    checkpoint: S.f5Checkpoint(10) });
  store4.upsertBatch({ file: S.F5_FILE_B, calls: [makeDb.f5Call({ prompt_id: F5_NATIVE, request_id: 'req-b', model: 'm-b' })], checkpoint: S.f5Checkpoint(15) });
  assert.equal(store4.db.prepare('SELECT identity_conflict FROM usage_calls').get().identity_conflict, 1);
  store4.upsertBatch({ file: S.F5_FILE_B, calls: [makeDb.f5Call({ prompt_id: S.F5_EVENT })],
    prompts: [makeDb.f5Prompt(S.F5_EVENT, 'a'.repeat(64), F5_NATIVE)], checkpoint: S.f5Checkpoint(20) });
  assert.equal(store4.db.prepare('SELECT prompt_id FROM usage_calls').get().prompt_id, F5_NATIVE,
    'a conflicted identity is left as recorded');
});

// The event prompt id is a PUBLIC WIRE IDENTIFIER with an exact
// contract, not a shape that merely ends in a digest. The parser asserts the same pattern on its
// own output (`usage-ledger-parse.test.js`), so the two sides cannot drift.
S.test('only the exact codex-prompt:<64 hex> contract id is proof of a refinement', () => {
  const digest = 'a'.repeat(64);
  const contractId = `codex-prompt:${digest}`;
  assert.match(contractId, /^codex-prompt:[0-9a-f]{64}$/, 'the contract the writer and the parser share');

  // None of these is the contract id of this digest, even though one of them ENDS with it.
  for (const bogus of [`bogus-prefix:${digest}`, `codex-prompt:${digest}A`, `codex-prompt:${'A'.repeat(64)}`, digest, `codex-prompt:${'a'.repeat(63)}`]) {
    const store = makeDb.open(makeDb.makeDbPath());
    store.upsertBatch({ file: S.F5_FILE_A, calls: [makeDb.f5Call({ prompt_id: F5_NATIVE })], checkpoint: S.f5Checkpoint(10) });
    store.upsertBatch({ file: S.F5_FILE_B, calls: [makeDb.f5Call({ prompt_id: bogus })],
      prompts: [makeDb.prompt({ session_id: 'sess-root', prompt_id: bogus, source_event_digest: digest, native_turn_id: F5_NATIVE, preview: 'q', text: 'q' })],
      checkpoint: S.f5Checkpoint(20) });
    assert.equal(store.db.prepare('SELECT prompt_id FROM usage_calls').get().prompt_id, F5_NATIVE,
      `${bogus} must not rewrite the legacy native correlation`);
  }

  // Positive control: the exact contract id of the same digest DOES refine.
  const ok = makeDb.open(makeDb.makeDbPath());
  ok.upsertBatch({ file: S.F5_FILE_A, calls: [makeDb.f5Call({ prompt_id: F5_NATIVE })], checkpoint: S.f5Checkpoint(10) });
  ok.upsertBatch({ file: S.F5_FILE_B, calls: [makeDb.f5Call({ prompt_id: contractId })],
    prompts: [makeDb.f5Prompt(contractId, digest, F5_NATIVE)], checkpoint: S.f5Checkpoint(20) });
  assert.equal(ok.db.prepare('SELECT prompt_id FROM usage_calls').get().prompt_id, contractId);
});

// The exact-event purge proof can live in the v4 child table alone.
S.test('purge-event proof in the child table redacts a new id on insert and on update', () => {
  const digest = 'd'.repeat(64);
  const newId = `codex-prompt:${digest}`;
  const store = makeDb.open(makeDb.makeDbPath());
  store.db.prepare('INSERT INTO usage_prompt_purges(session_id,prompt_id,purged_at) VALUES(?,?,1)').run('s1', 'p-old');
  store.db.prepare('INSERT INTO usage_prompt_purge_events(session_id,prompt_id,source_event_digest) VALUES(?,?,?)')
    .run('s1', 'p-old', digest);

  // INSERT arm: the same event must not be born readable under a NEW id.
  store.upsertBatch({ file: S.FILE, prompts: [makeDb.prompt({ session_id: 's1', prompt_id: newId, source_event_digest: digest, preview: 'secret', text: 'secret' })], checkpoint: S.f5Checkpoint(10) });
  const born = store.db.prepare('SELECT * FROM usage_prompts WHERE prompt_id = ?').get(newId);
  assert.ok(born, 'the fact is still stored: a purge removes text, never counts or attribution');
  assert.equal(born.preview, null);
  assert.equal(born.text, null, 'the same event must not reappear under a new id');

  // UPDATE arm: a FULLY POPULATED row whose purge proof lives only in the v4 child
  // table, replayed with a BYTE-IDENTICAL incoming fact. No other column moves, so the clear must
  // come from the purge proof itself -- and the replay after that must write nothing.
  const store2 = makeDb.open(makeDb.makeDbPath());
  const full = makeDb.prompt({ session_id: 's1', prompt_id: newId, source_event_digest: digest, preview: 'secret', text: 'secret' });
  store2.upsertBatch({ file: S.FILE, prompts: [full], checkpoint: S.f5Checkpoint(10) });
  assert.equal(store2.db.prepare('SELECT text FROM usage_prompts WHERE prompt_id = ?').get(newId).text, 'secret');
  store2.db.prepare('INSERT INTO usage_prompt_purges(session_id,prompt_id,purged_at) VALUES(?,?,1)').run('s1', 'p-old');
  store2.db.prepare('INSERT INTO usage_prompt_purge_events(session_id,prompt_id,source_event_digest) VALUES(?,?,?)').run('s1', 'p-old', digest);

  const beforeReplay = store2.revision();
  store2.upsertBatch({ file: S.FILE, prompts: [full], checkpoint: S.f5Checkpoint(20) });
  const cleared = store2.db.prepare('SELECT * FROM usage_prompts WHERE prompt_id = ?').get(newId);
  assert.equal(cleared.preview, null, 'the first identical replay clears the preview');
  assert.equal(cleared.text, null, '... and the stored text, with no metadata change to lean on');
  assert.ok(store2.revision() > beforeReplay, 'the redaction is a counted change');

  const settled = store2.revision();
  store2.upsertBatch({ file: S.FILE, prompts: [full], checkpoint: S.f5Checkpoint(30) });
  assert.equal(store2.revision(), settled, 'the second identical replay is a no-op');
  assert.equal(store2.db.prepare('SELECT preview FROM usage_prompts WHERE prompt_id = ?').get(newId).preview, null);
});

// An OLD native-ID redaction with NO event proof at all must still fence the new
// event-ID prompt that is linked to it by the exact native turn id. Redacting is the only safe
// reading -- we never guess which human of that native turn was purged, and we never invent proof.
S.test('an unresolved old native-ID redaction fences the new event id', () => {
  const digest = 'f'.repeat(64);
  const newId = `codex-prompt:${digest}`;
  const nativeId = '019f0001-1000-7000-8000-000000000000';
  const store = makeDb.open(makeDb.makeDbPath());
  // v3 shape: the tombstone names the OLD native correlation and carries no event evidence at all.
  store.db.prepare('INSERT INTO usage_prompt_purges(session_id,prompt_id,purged_at) VALUES(?,?,0)').run('s1', nativeId);
  store.upsertBatch({ file: S.FILE, prompts: [
    makeDb.prompt({ session_id: 's1', prompt_id: newId, source_event_digest: digest, native_turn_id: nativeId, preview: 'secret', text: 'secret' }),
  ], checkpoint: S.f5Checkpoint(10) });
  const fenced = store.db.prepare('SELECT * FROM usage_prompts WHERE prompt_id = ?').get(newId);
  assert.ok(fenced, 'the fact is still stored: a redaction removes text, never counts or attribution');
  assert.equal(fenced.preview, null, 'the unresolved native correlation redacts conservatively');
  assert.equal(fenced.text, null, 'stored text stays NULL, so no source detail read can reveal it');
  assert.equal(fenced.native_turn_id, nativeId, 'the correlation itself is preserved as evidence');
  // No fake event proof was created for the fence.
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompt_purge_events').get().n, 0);
});

S.test('a KNOWN old event proof keeps exact matching; other humans of that native turn survive', () => {
  const knownDigest = '1'.repeat(64);
  const otherDigest = '2'.repeat(64);
  const nativeId = '019f0002-1000-7000-8000-000000000000';
  const store = makeDb.open(makeDb.makeDbPath());
  store.db.prepare('INSERT INTO usage_prompt_purges(session_id,prompt_id,purged_at,source_event_digest) VALUES(?,?,0,?)')
    .run('s1', nativeId, knownDigest);
  // A DIFFERENT human of the same native turn: the trap is resolved, so exact matching decides and
  // this prompt keeps its text.
  store.upsertBatch({ file: S.FILE, prompts: [
    makeDb.prompt({ session_id: 's1', prompt_id: `codex-prompt:${otherDigest}`, source_event_digest: otherDigest, native_turn_id: nativeId, preview: 'other human', text: 'other human' }),
  ], checkpoint: S.f5Checkpoint(10) });
  const kept = store.db.prepare('SELECT * FROM usage_prompts WHERE prompt_id = ?').get(`codex-prompt:${otherDigest}`);
  assert.equal(kept.preview, 'other human');
  assert.equal(kept.text, 'other human', 'only the purged human is redacted, not the whole native turn');

  // A tombstone whose only proof is a CHILD row naming a different event is equally "resolved".
  const store2 = makeDb.open(makeDb.makeDbPath());
  store2.db.prepare('INSERT INTO usage_prompt_purges(session_id,prompt_id,purged_at) VALUES(?,?,0)').run('s1', nativeId);
  store2.db.prepare('INSERT INTO usage_prompt_purge_events(session_id,prompt_id,source_event_digest) VALUES(?,?,?)')
    .run('s1', nativeId, knownDigest);
  store2.upsertBatch({ file: S.FILE, prompts: [
    makeDb.prompt({ session_id: 's1', prompt_id: `codex-prompt:${otherDigest}`, source_event_digest: otherDigest, native_turn_id: nativeId, preview: 'other human', text: 'other human' }),
  ], checkpoint: S.f5Checkpoint(10) });
  assert.equal(store2.db.prepare('SELECT text FROM usage_prompts WHERE prompt_id = ?').get(`codex-prompt:${otherDigest}`).text, 'other human');
});


S.test('task relation mutations split selected suffix and merge whole task with CAS and divider fences', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const turns = [makeDb.taskTurn('a'), makeDb.taskTurn('b', { text: 'continue' }), makeDb.taskTurn('c', { text: 'go' }), makeDb.taskTurn('d')];
  store.applyTaskSnapshot(makeDb.taskSnapshot(turns));
  let state = store.readTaskState('ctm-one');
  assert.throws(() => store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: 'a', action: 'merge_prev', expected_revision: state.projection_revision }), { code: 'first_task', status: 409 });
  const split = store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: 'b', action: 'split', expected_revision: state.projection_revision });
  assert.equal(split.turns.find((t) => t.turn_key === 'b').user_relation, 'starts_new_task');
  assert.equal(split.turns.find((t) => t.turn_key === 'c').user_relation, 'continues_current_task');
  assert.throws(() => store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: 'b', action: 'merge_prev', expected_revision: state.projection_revision }), { code: 'stale_revision', status: 409 });
  const merged = store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: 'c', action: 'merge_prev', grouping: 'jev', expected_revision: split.projection_revision });
  assert.equal(merged.turns.find((t) => t.turn_key === 'b').user_relation, 'continues_current_task');
  assert.equal(merged.turns.find((t) => t.turn_key === 'c').user_relation, 'continues_current_task');
  state = store.readTaskState('ctm-one');
  assert.throws(() => store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: 'missing', action: 'split', expected_revision: state.projection_revision }), { status: 404 });
  store.applyTaskSnapshot(makeDb.taskSnapshot([makeDb.taskTurn('a'), makeDb.taskTurn('clear', { kind: 'clear', text: '/clear' }), makeDb.taskTurn('d')], { canonical_generation: 2 }));
  state = store.readTaskState('ctm-one');
  assert.throws(() => store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: 'd', action: 'merge_prev', expected_revision: state.projection_revision }), { code: 'hard_divider', status: 409 });
});

S.test('partial snapshots retain history and exact fallback migration preserves intent without conflicting merges', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const fallback = makeDb.taskTurn('fallback:a', { canonical_turn_id: null, identity_basis: 'source_ref', source_refs: [{ session_id: 'provider', prompt_id: 'same' }] });
  store.applyTaskSnapshot(makeDb.taskSnapshot([fallback]));
  store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: fallback.turn_key, action: 'split', expected_revision: 1 });
  store.applyTaskSnapshot(makeDb.taskSnapshot([makeDb.taskTurn('z')], { complete: false, canonical_generation: 2 }));
  assert.equal(store.readTaskState('ctm-one').turns.length, 1);
  assert.ok(store.readTaskState('ctm-one').archived_overrides.some((turn) => turn.turn_key === fallback.turn_key));
  const canonical = makeDb.taskTurn('canonical:a', { source_refs: fallback.source_refs });
  const applied = store.applyTaskSnapshot(makeDb.taskSnapshot([canonical, makeDb.taskTurn('z')], { canonical_generation: 3 }));
  assert.equal(applied.migrated_overrides, 1);
  const state = store.readTaskState('ctm-one');
  assert.equal(state.turns.find((turn) => turn.turn_key === 'canonical:a').user_relation, 'starts_new_task');
  assert.equal(state.turns.some((turn) => turn.turn_key === fallback.turn_key), false);
  store.applyTaskSnapshot(makeDb.taskSnapshot([canonical], { ctm_session_id: 'ctm-two' }));
  assert.equal(store.readTaskState('ctm-two').turns[0].user_relation, null, 'same keys in another CTM scope do not inherit intent');
  const ambiguous = store.applyTaskSnapshot(makeDb.taskSnapshot([makeDb.taskTurn('x', { source_refs: canonical.source_refs }), makeDb.taskTurn('y', { source_refs: canonical.source_refs })], { canonical_generation: 4 }));
  assert.ok(ambiguous.unresolved_overrides > 0);
  assert.ok(store.readTaskState('ctm-one').archived_overrides.some((turn) => turn.unresolved_override && turn.user_relation));
});

S.test('task purge hides projected text and snapshot/reset cannot resurrect intent or text', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const turn = makeDb.taskTurn('a');
  store.applyTaskSnapshot(makeDb.taskSnapshot([turn]));
  store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: 'a', action: 'split', expected_revision: 1 });
  store.purgePromptText('provider', 'a');
  assert.equal(store.readTaskState('ctm-one').turns[0].text, null);
  store.applyTaskSnapshot(makeDb.taskSnapshot([turn], { canonical_generation: 2 }));
  const persisted = store.readTaskState('ctm-one').turns[0];
  assert.equal(persisted.text, null);
  assert.equal(persisted.user_relation, 'starts_new_task');
});

S.test('judge results bind exact context, error stays pending, and changed context rejects late answer', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  store.applyTaskSnapshot(makeDb.taskSnapshot([makeDb.taskTurn('a'), makeDb.taskTurn('b')]));
  const pending = store.pendingTaskJudgments({ limit: 25 });
  const job = pending.find((row) => row.turn_key === 'b');
  assert.ok(job);
  assert.ok(job.state.length <= 2400);
  assert.equal(store.applyTaskJudgment({ ...job, error_code: 'network_failed' }).pending, true);
  assert.equal(store.pendingTaskJudgments({ limit: 25 }).some((row) => row.turn_key === 'b'), false);
  assert.throws(() => store.applyTaskJudgment({ ...job, fingerprint: 'stale', relation: 'starts_new_task', probability: 0.8, model: 'judge', observed_at: 1 }), { code: 'stale_judgment', status: 409 });
  const result = store.applyTaskJudgment({ ...job, relation: 'starts_new_task', probability: 0.8, model: 'judge', observed_at: 1 });
  assert.equal(result.accepted, true);
  assert.equal(store.pendingTaskJudgments({ limit: 25 }).some((row) => row.turn_key === 'b'), false);
  store.applyTaskSnapshot(makeDb.taskSnapshot([makeDb.taskTurn('a', { text: 'Changed predecessor text', content_fingerprint: 'changed-predecessor' }), makeDb.taskTurn('b')], { canonical_generation: 2 }));
  assert.throws(() => store.applyTaskJudgment({ ...job, relation: 'starts_new_task', probability: 0.8, model: 'judge', observed_at: 2 }), { code: 'stale_judgment', status: 409 });
});

S.test('task snapshots enforce qualified source proof and retain conflicting fallback overrides as unresolved intent', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const shared = [{ session_id: 'provider-one', prompt_id: 'same-id' }];
  const first = makeDb.taskTurn('fa', { canonical_turn_id: null, identity_basis: 'source_pending', source_refs: shared });
  const second = makeDb.taskTurn('fb', { canonical_turn_id: null, identity_basis: 'source_pending', source_refs: shared });
  store.applyTaskSnapshot(makeDb.taskSnapshot([first, second]));
  store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: 'fa', action: 'split', expected_revision: 1 });
  let state = store.readTaskState('ctm-one');
  store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: 'fb', action: 'merge_prev', expected_revision: state.projection_revision });
  store.applyTaskSnapshot(makeDb.taskSnapshot([makeDb.taskTurn('canonical', { source_refs: shared })], { canonical_generation: 2 }));
  state = store.readTaskState('ctm-one');
  assert.equal(state.turns.find((t) => t.turn_key === 'canonical').user_relation, null);
  assert.equal(state.archived_overrides.filter((t) => t.unresolved_override && t.user_relation).length, 2);
  store.applyTaskSnapshot(makeDb.taskSnapshot([makeDb.taskTurn('different-provider', { source_refs: [{ session_id: 'provider-two', prompt_id: 'same-id' }] })], { canonical_generation: 3 }));
  assert.equal(store.readTaskState('ctm-one').turns.find((t) => t.turn_key === 'different-provider').user_relation, null);
  assert.throws(() => store.applyTaskSnapshot({ ctm_session_id: 'too-large', turns: Array.from({ length: 2001 }, (_, i) => makeDb.taskTurn(String(i))) }), { status: 400 });
  assert.throws(() => store.applyTaskSnapshot(makeDb.taskSnapshot([makeDb.taskTurn('large', { text: 'x'.repeat(2 * 1024 * 1024) })])), { status: 400 });
});

S.test('legacy canonical override migration accepts exact admitted turn and predecessor head only', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const snapshot = makeDb.taskSnapshot([makeDb.taskTurn('canonical:a'), makeDb.taskTurn('canonical:b')]);
  snapshot.migration_candidates = [
    { turn_key: 'canonical:a', canonical_turn_id: 'canonical:a', user_head_turn_key: 'canonical:a' },
    { turn_key: 'canonical:b', canonical_turn_id: 'canonical:b', user_head_turn_key: 'canonical:a' },
    { turn_key: 'absent', canonical_turn_id: 'absent', user_head_turn_key: 'canonical:a' },
  ];
  store.applyTaskSnapshot(snapshot);
  const state = store.readTaskState('ctm-one');
  assert.deepEqual(state.turns.map((turn) => turn.user_relation), ['starts_new_task', 'continues_current_task']);
  const revision = store.revision();
  assert.equal(store.applyTaskSnapshot(snapshot).changed, false);
  assert.equal(store.revision(), revision);
});

S.test('partial projection rollover keeps latest2000 reachable and archived intent indexed for exact migration', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const window = (offset) => Array.from({ length: 2000 }, (_, index) => makeDb.taskTurn(`turn-${String(offset + index).padStart(5, '0')}`, {
    position_key: String(index).padStart(5, '0'), canonical_turn_id: null, identity_basis: 'source_pending',
    source_refs: [{ session_id: 'provider-rollover', prompt_id: `prompt-${offset + index}` }],
  }));
  const first = window(0);
  store.applyTaskSnapshot(makeDb.taskSnapshot(first, { complete: false }));
  store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: first[0].turn_key, action: 'split', expected_revision: 1 });
  const latest = window(2000);
  store.applyTaskSnapshot(makeDb.taskSnapshot(latest, { complete: false, canonical_generation: 2 }));
  let state = store.readTaskState('ctm-one');
  assert.equal(state.turns.length, 2000);
  assert.equal(state.turns[0].turn_key, latest[0].turn_key);
  assert.equal(state.turns.at(-1).turn_key, latest.at(-1).turn_key);
  assert.ok(state.archived_overrides.some((row) => row.turn_key === first[0].turn_key));
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_task_turns WHERE ctm_session_id=?').get('ctm-one').n, 4000);
  store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: latest.at(-1).turn_key, action: 'split', expected_revision: state.projection_revision });
  const jobs = store.pendingTaskJudgments({ limit: 25 });
  assert.ok(jobs.length > 0);
  assert.ok(jobs.every((job) => latest.some((turn) => turn.turn_key === job.turn_key)));
  assert.equal(store.applyTaskJudgment({ ...jobs[0], relation: 'starts_new_task', probability: 0.8, model: 'test-judge', observed_at: 1 }).accepted, true);
  const canonical = makeDb.taskTurn('canonical:archived', { source_refs: first[0].source_refs });
  const applied = store.applyTaskSnapshot(makeDb.taskSnapshot([canonical], { canonical_generation: 3, complete: false }));
  assert.equal(applied.migrated_overrides, 1);
  state = store.readTaskState('ctm-one');
  assert.equal(state.turns[0].user_relation, 'starts_new_task');
  assert.equal(store.db.prepare('SELECT user_relation FROM usage_task_turns WHERE ctm_session_id=? AND turn_key=?').get('ctm-one', first[0].turn_key).user_relation, null);
});

S.test('omitted snapshot text reuses matching original content only within bound and never restores purged content', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const turns = [makeDb.taskTurn('a'), makeDb.taskTurn('b')];
  store.applyTaskSnapshot(makeDb.taskSnapshot(turns));
  const elided = turns.map((turn) => ({ ...turn, text: null, text_omitted: true }));
  store.applyTaskSnapshot(makeDb.taskSnapshot(elided, { canonical_generation: 2 }));
  let state = store.readTaskState('ctm-one');
  assert.deepEqual(state.turns.map((turn) => turn.text), turns.map((turn) => turn.text));
  const changed = [{ ...elided[0], content_fingerprint: 'different-original' }, elided[1]];
  store.applyTaskSnapshot(makeDb.taskSnapshot(changed, { canonical_generation: 3 }));
  state = store.readTaskState('ctm-one');
  assert.equal(state.turns[0].text, null);
  assert.equal(state.turns[0].text_omitted, 1);
  assert.equal(state.turns[1].judge_context_fingerprint, null, 'missing adjacent human context blocks judgment');
  store.purgePromptText('provider', 'b');
  store.applyTaskSnapshot(makeDb.taskSnapshot(elided, { canonical_generation: 4 }));
  assert.equal(store.readTaskState('ctm-one').turns[1].text, null);
});

S.test('durable purge source digests and all aliases survive the reset gap without a task projection', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  const file = { source_path: '/tmp/synthetic-purge-source.jsonl', provider: 'claude', session_id: 'purge-source', agent_id: '' };
  const prompt = { session_id: 'purge-source', prompt_id: 'purge-prompt', ts: 1, preview: 'private synthetic', text: 'private synthetic',
    provider_message_digest: 'preferred-uuid-digest', source_event_digest: 'event-one', content_fingerprint: 'original-hash' };
  store.upsertBatch({ file, prompts: [prompt], aliases: [
    { session_id: 'purge-source', prompt_id: 'purge-prompt', provider_message_digest: 'alias-one' },
    { session_id: 'purge-source', prompt_id: 'purge-prompt', provider_message_digest: 'alias-two' },
  ] });
  store.purgePromptText('purge-source', 'purge-prompt');
  // A Claude re-read deletes a fact only when the vendor id it came from was OBSERVED
  // and the new reading no longer emits it. That is exactly this pass: the file still carries the
  // `purge-prompt` record, and the re-read emits nothing (its rows are gone from the reading).
  store.upsertBatch({ file, reset: true, prompts: [], observed: { prompts: ['purge-prompt'] }, final: true });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompts').get().n, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_task_turns').get().n, 0);
  const tombstone = store.db.prepare('SELECT * FROM usage_prompt_purges WHERE session_id=? AND prompt_id=?').get('purge-source', 'purge-prompt');
  assert.equal(tombstone.provider_message_digest, 'preferred-uuid-digest');
  assert.equal(tombstone.source_event_digest, 'event-one');
  assert.deepEqual(store.db.prepare('SELECT provider_message_digest FROM usage_prompt_purge_aliases ORDER BY provider_message_digest').all().map((row) => row.provider_message_digest), ['alias-one', 'alias-two', 'preferred-uuid-digest']);
  store.upsertBatch({ file, prompts: [{ ...prompt, source_event_digest: 'event-two' }] });
  assert.equal(store.db.prepare('SELECT text FROM usage_prompts').get().text, null);
  // The same re-read again, now that the row carries a second event identity: the doomed row's
  // evidence steps run before the sweep deletes it, so the new event digest is captured too.
  store.upsertBatch({ file, reset: true, prompts: [], observed: { prompts: ['purge-prompt'] }, final: true });
  assert.deepEqual(store.db.prepare('SELECT source_event_digest FROM usage_prompt_purge_events ORDER BY source_event_digest').all().map((row) => row.source_event_digest), ['event-one', 'event-two']);
  store.purgePromptText('purge-source', 'not-yet-seen');
  store.upsertBatch({ file, prompts: [{ ...prompt, prompt_id: 'not-yet-seen', provider_message_digest: 'late-digest' }] });
  assert.equal(store.db.prepare('SELECT provider_message_digest FROM usage_prompt_purges WHERE prompt_id=?').get('not-yet-seen').provider_message_digest, 'late-digest');
});

S.test('own turns with explicit user relations never claim pending paid judgments', () => {
  const store = makeDb.open(makeDb.makeDbPath());
  store.applyTaskSnapshot(makeDb.taskSnapshot([makeDb.taskTurn('a'), makeDb.taskTurn('b')]));
  const before = store.db.prepare('SELECT last_judge_attempt,judge_fingerprint FROM usage_task_turns WHERE turn_key=?').get('b');
  store.mutateTask({ ctm_session_id: 'ctm-one', turn_key: 'b', action: 'split', expected_revision: 1 });
  assert.equal(store.readTaskState('ctm-one').turns.find((turn) => turn.turn_key === 'b').rule_source, 'own');
  assert.equal(store.pendingTaskJudgments({ limit: 25 }).some((job) => job.turn_key === 'b'), false);
  const after = store.db.prepare('SELECT last_judge_attempt,judge_fingerprint FROM usage_task_turns WHERE turn_key=?').get('b');
  assert.deepEqual(after, before, 'user intent avoids both paid eligibility and an attempted judgment claim');
});

// --- (delegated-worker prompt attribution): schema v6 + the delegation edge ---------------



S.test('a fresh ledger and a v5 file both end at v6 with the usage_delegations table and both indexes', () => {
  // Fresh: the baseline path creates the whole v6 shape.
  const fresh = makeDb.open(makeDb.makeDbPath());
  assert.equal(fresh.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);
  makeDb.assertDelegationSchema(fresh, 'fresh');

  // A genuine v5 file: build the current schema, drop the v6 objects, stamp v5. The migration
  // ladder then has to walk 6 on top of the v5 tables.
  const dbPath = makeDb.makeDbPath();
  const first = makeDb.open(dbPath);
  first.upsertBatch({ file: S.FILE, calls: [makeDb.call({ call_key: 'k-v5', output: 3, output_final: 1 })] });
  first.db.exec('DROP TABLE usage_delegations');
  first.db.pragma('user_version = 5');
  first.close();

  const migrated = S.openUsageLedger(dbPath);
  S.STORES.push(migrated);
  assert.equal(migrated.db.pragma('user_version', { simple: true }), S.USAGE_LEDGER_SCHEMA_VERSION);
  makeDb.assertDelegationSchema(migrated, 'v5 -> v6');
  // The v5 facts are untouched by a pure-DDL step.
  assert.equal(migrated.db.prepare("SELECT count(*) AS n FROM usage_calls WHERE call_key = 'k-v5'").get().n, 1);
});