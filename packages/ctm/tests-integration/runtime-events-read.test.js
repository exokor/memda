'use strict';

// Correctness for lib/runtime-events-read (listRuntimeEvents/parseRuntimeEvent), extracted from
// db.js so the read-pool worker's 'readRuntimeThreadHistory' op and the main-thread db.js
// listRuntimeEvents/_parseRuntimeEvent share byte-identical query + parse logic (parity by
// construction — see db.js's delegation and workers/read-pool-worker.js's case). db.js's own
// listRuntimeEvents is a singleton wrapper around getDb(), so it isn't exercised directly here;
// instead we drive the shared lib functions against a standalone temp sqlite DB, which is what
// both call sites (main thread + worker) ultimately do.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { listRuntimeEvents, parseRuntimeEvent } = require('../lib/runtime-events-read');
const { ensureUsageSchema, createUsageStore } = require('@memda/shared/usage-store');
const { deriveCounterIntervals } = require('@memda/shared/usage-accounting');
const { ensureUsageReportingSchema } = require('@memda/shared/usage-reporting-schema');
const { createUsageReportingStore } = require('@memda/shared/usage-reporting-store');
const tempDb = require('../tests/helpers/temp-db');
const ctmDb = require('../db');

let tmpDir = '';
let dbPath = '';
let db = null;

const SID = 'ctm-runtime-events-read';

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-events-read-'));
  dbPath = path.join(tmpDir, 'task-manager.db');
  db = new Database(dbPath);
  // Mirrors db.js runtimeKernelSchemaSql()'s ctm_runtime_events CREATE TABLE exactly.
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT, modified_at TEXT,
      provider TEXT DEFAULT '', model TEXT DEFAULT '',
      tokens_total INTEGER, tokens_ctx INTEGER, tokens_window INTEGER,
      tokens_exact INTEGER DEFAULT 0, tokens_breakdown TEXT, tokens_updated_at TEXT,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE ctm_runtime_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      ctm_session_id TEXT NOT NULL,
      agent_session_id TEXT DEFAULT '',
      origin_instance_id TEXT DEFAULT '',
      turn_id TEXT DEFAULT '',
      adapter TEXT NOT NULL,
      event_type TEXT NOT NULL,
      total_tokens INTEGER, context_tokens INTEGER, context_window INTEGER,
      context_pct REAL, pct_left_native REAL, post_tokens INTEGER, cost_usd REAL,
      auto_compact INTEGER, exact INTEGER, suppress_pct INTEGER, compacted INTEGER,
      provider TEXT DEFAULT '', model TEXT DEFAULT '', fidelity TEXT DEFAULT '',
      source TEXT DEFAULT '', compact_boundary_id TEXT DEFAULT '',
      created_at_ms INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.prepare(`INSERT INTO agent_sessions (
    agent_session_id, ctm_session_id, provider, model, tokens_total, tokens_ctx,
    tokens_window, tokens_exact, tokens_breakdown, tokens_updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'agent-1', SID, 'openai', 'gpt-test', 1000, 120, 200000, 1,
    JSON.stringify({ input: 700, output: 200, cacheRead: 300, cacheCreate: 0, reasoning: 50, costUsd: 1.25, costSource: 'current_tariff' }),
    '2026-09-27T00:00:00.000Z'
  );
  const ins = db.prepare(`
    INSERT INTO ctm_runtime_events (
      event_id, idempotency_key, ctm_session_id, agent_session_id, turn_id,
      adapter, event_type, total_tokens, context_tokens, context_window, exact,
      provider, model, source, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // id 1..5, ASC by insertion.
  ins.run('evt-1', 'idem-1', SID, 'agent-1', 'turn-a', 'codex', 'user_input', 10, 5, 100, 1, 'openai', 'gpt-test', 'test', 100);
  ins.run('evt-2', 'idem-2', SID, 'agent-1', 'turn-a', 'codex', 'assistant_message', 20, 8, 100, 1, 'openai', 'gpt-test', 'test', 200);
  ins.run('evt-3', 'idem-3', SID, 'agent-1', 'turn-b', 'codex', 'user_input', 30, 10, 100, 1, 'openai', 'gpt-test', 'test', 300);
  // A payload-free fixed-metadata event is valid and parses as an empty payload.
  ins.run('evt-4', 'idem-4', SID, 'agent-1', 'turn-b', 'codex', 'assistant_message', null, null, null, null, '', '', '', 400);
  ins.run('evt-5', 'idem-5', SID, 'agent-1', 'turn-b', 'codex', 'error', 50, 12, 100, 1, 'openai', 'gpt-test', 'test', 500);
  // A different session — must never leak into SID's results.
  ins.run('evt-other', 'idem-other', 'ctm-other-session', 'agent-2', '', 'claude', 'user_input', 1, 1, 10, 1, 'claude', 'claude-test', 'test', 50);
});

after(() => {
  if (db) { try { db.close(); } catch {} }
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});

test('listRuntimeEvents orders by id ASC and scopes to the session', () => {
  const events = listRuntimeEvents(db, SID);
  assert.equal(events.length, 5);
  assert.deepEqual(events.map((e) => e.id), [1, 2, 3, 4, 5]);
  assert.ok(events.every((e) => e.ctmSessionId === SID && e.ctm_session_id === SID));
});

test('listRuntimeEvents sinceId filters strictly greater-than', () => {
  const events = listRuntimeEvents(db, SID, { sinceId: 2 });
  assert.deepEqual(events.map((e) => e.id), [3, 4, 5]);
});

test('listRuntimeEvents turnId filters to that turn only', () => {
  const events = listRuntimeEvents(db, SID, { turnId: 'turn-a' });
  assert.deepEqual(events.map((e) => e.id), [1, 2]);
  const otherTurn = listRuntimeEvents(db, SID, { turnId: 'turn-b' });
  assert.deepEqual(otherTurn.map((e) => e.id), [3, 4, 5]);
});

test('listRuntimeEvents can fetch a typed newest-first replay window', () => {
  const events = listRuntimeEvents(db, SID, { eventType: 'assistant_message', newestFirst: true, limit: 10 });
  assert.deepEqual(events.map((e) => e.id), [4, 2]);
  assert.ok(events.every((event) => event.type === 'assistant_message'));
});

test('listRuntimeEvents caps limit at 5000 even when a larger limit is requested', () => {
  const events = listRuntimeEvents(db, SID, { limit: 999999 });
  // Only 5 rows exist for SID; this asserts the cap doesn't throw / misbehave and still
  // returns everything under the real (small) row count — the cap math itself is covered by
  // the unfiltered all-event query deliberately retains its historical cap.
  assert.equal(events.length, 5);
});

test('listRuntimeEvents limit bounds the number of rows returned', () => {
  const events = listRuntimeEvents(db, SID, { limit: 2 });
  assert.deepEqual(events.map((e) => e.id), [1, 2]);
});

test('listRuntimeEvents returns [] for a missing/empty session id', () => {
  assert.deepEqual(listRuntimeEvents(db, ''), []);
  assert.deepEqual(listRuntimeEvents(db, '   '), []);
  assert.deepEqual(listRuntimeEvents(db, 'no-such-session'), []);
});

test('parseRuntimeEvent reconstructs compatibility metrics from fixed columns', () => {
  const events = listRuntimeEvents(db, SID, { turnId: 'turn-a' });
  const [first] = events;
  assert.deepEqual(first.payload, {
    cumulativeTotal: 10, contextTokens: 5, contextWindow: 100, exact: true,
    provider: 'openai', model: 'gpt-test', source: 'test',
  });
  assert.equal(first.eventId, 'evt-1');
  assert.equal(first.event_id, 'evt-1');
  assert.equal(first.idempotencyKey, 'idem-1');
  assert.equal(first.idempotency_key, 'idem-1');
  assert.equal(first.agentSessionId, 'agent-1');
  assert.equal(first.turnId, 'turn-a');
  assert.equal(first.turn_id, 'turn-a');
  assert.equal(first.type, 'user_input');
  assert.equal(first.event_type, 'user_input');
  assert.equal(first.createdAtMs, 100);
  assert.equal(first.created_at_ms, 100);
});

test('parseRuntimeEvent returns an empty compatibility payload for an all-null metric row', () => {
  const events = listRuntimeEvents(db, SID, { turnId: 'turn-b' });
  const malformed = events.find((e) => e.eventId === 'evt-4');
  assert.ok(malformed, 'expected evt-4 to be present');
  assert.deepEqual(malformed.payload, {});
  assert.equal(malformed.payload_json, '{}');
});

test('parseRuntimeEvent returns null for a falsy row', () => {
  assert.equal(parseRuntimeEvent(null), null);
  assert.equal(parseRuntimeEvent(undefined), null);
});

test('usage store persists normalized evidence, rejects unsafe fields, and de-duplicates replay', () => {
  ensureUsageSchema(db);
  const store = createUsageStore(db);
  const observation = {
    id: 'usage-observation-1', source: 'provider-stream', source_record_id: 'receipt-1',
    source_stream_id: 'stream-1', epoch: 'incarnation-1', sequence: 1, revision: 1,
    observation_type: 'attempt', attempt_id: 'attempt-1', session_id: SID,
    origin_prompt_id: 'prompt-1', provider: 'openai', served_model: 'gpt-test',
    usage_final: false, occurred_at: '2026-09-27T00:00:00.000Z',
    observed_at: '2026-09-27T00:00:01.000Z',
    usage: { prompt_tokens: 12, completion_tokens: 4, prompt: 'must not persist' },
    headers: { authorization: 'must not persist' }, tool_arguments: { dangerous: true },
  };
  const first = store.recordObservations([observation]);
  assert.equal(first.inserted, 1);
  assert.equal(store.recordObservations([observation]).inserted, 0);
  const listed = store.listObservations({ sessionId: SID });
  assert.equal(listed.observations.length, 1);
  assert.equal(listed.observations[0].usage.input_total, 12);
  assert.equal(Object.hasOwn(listed.observations[0], 'headers'), false);
  assert.equal(Object.hasOwn(listed.observations[0], 'tool_arguments'), false);
  assert.equal(Object.hasOwn(listed.observations[0].usage, 'prompt'), false);
});

test('usage store preserves revisions, paginates consumption order, and rejects an invalid batch atomically', () => {
  ensureUsageSchema(db);
  const store = createUsageStore(db);
  const make = (id, sequence) => ({
    id, source: 'provider-stream', source_record_id: id, source_stream_id: 'stream-2',
    epoch: 'incarnation-2', sequence, revision: 1, observation_type: 'attempt',
    attempt_id: id, session_id: SID, usage_final: true,
    occurred_at: '2026-09-27T00:00:00.000Z', observed_at: `2026-09-27T00:00:0${sequence}.000Z`,
    usage: { prompt_tokens: sequence, completion_tokens: 1 },
  });
  assert.equal(store.recordObservations([make('usage-observation-2', 2), make('usage-observation-3', 3)]).inserted, 2);
  const first = store.listObservations({ sessionId: SID, limit: 1 });
  assert.equal(first.observations.length, 1);
  assert.equal(first.has_more, true);
  assert.ok(first.next_cursor);
  const second = store.listObservations({ sessionId: SID, limit: 10, after: first.next_cursor });
  assert.ok(second.observations.length >= 1);
  assert.throws(() => store.recordObservations([make('usage-observation-4', 4), { id: 'bad' }]), /source|observation/i);
  assert.equal(store.listObservations({ sessionId: SID }).observations.some((row) => row.id === 'usage-observation-4'), false);
});

test('usage store purge fences reject replay for an exact purged prompt', () => {
  ensureUsageSchema(db);
  const store = createUsageStore(db);
  const row = {
    id: 'usage-observation-purge', source: 'provider-stream', source_record_id: 'purge-1',
    source_stream_id: 'stream-purge', epoch: 'incarnation-purge', sequence: 1, revision: 1,
    observation_type: 'attempt', attempt_id: 'attempt-purge', session_id: SID,
    origin_prompt_id: 'prompt-purge', usage_final: true,
    occurred_at: '2026-09-27T00:00:00.000Z', observed_at: '2026-09-27T00:00:01.000Z',
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  };
  store.recordObservations([row]);
  assert.equal(store.purge({ sessionId: SID, promptIds: ['prompt-purge'], contentGeneration: 5 }).deleted, 1);
  assert.throws(() => store.recordObservations([{ ...row, revision: 2 }]), /purged|fence/i);
});

test('usage store orders and filters by canonical consumption time with a durable revision', () => {
  ensureUsageSchema(db);
  const store = createUsageStore(db);
  const make = (id, occurredAt, observedAt) => ({
    id, source: 'time-stream', source_record_id: id, source_stream_id: 'time-stream', epoch: 'e1', sequence: 1,
    observation_type: 'outcome', session_id: SID, occurred_at: occurredAt, observed_at: observedAt,
  });
  const first = store.recordObservations([make('consumed-later', '2026-09-27T10:00:00+02:00', '2026-09-27T00:00:00.000Z')]);
  const second = store.recordObservations([make('consumed-earlier', '2026-09-27T01:00:00.000Z', '2026-09-27T23:00:00.000Z')]);
  assert.ok(second.revision > first.revision);
  const page = store.listObservations({ sessionId: SID, from: '2026-09-27T00:30:00.000Z', to: '2026-09-27T02:00:00.000Z' });
  assert.deepEqual(page.observations.map((row) => row.id), ['consumed-earlier']);
  assert.equal(page.observations[0].usage, null, 'outcome observations do not synthesize token evidence');
  assert.throws(() => store.recordObservations([make('invalid-time', 'September 27 2026', '2026-09-27T00:00:00Z')]), /ISO-8601/);
});

test('usage store recognizes canonical usage without treating it as provider raw usage', () => {
  ensureUsageSchema(db);
  const store = createUsageStore(db);
  store.recordObservations([{
    id: 'canonical-usage', source: 'canonical-stream', source_record_id: 'canonical-receipt',
    observation_type: 'attempt', attempt_id: 'canonical-attempt', session_id: SID,
    occurred_at: '2026-09-27T02:00:00.000Z', observed_at: '2026-09-27T02:00:00.000Z', usage_final: true,
    usage: { input_total: 4, output_total: 2, cache_read_input: 0, cache_write_input: 0 },
  }]);
  const row = store.listObservations({ sessionId: SID }).observations.find((item) => item.id === 'canonical-usage');
  assert.equal(row.usage.valid, true);
  assert.equal(row.usage.input_total, 4);
});

test('usage store rejects changed duplicate evidence but advances a monotonic duplicate checkpoint', () => {
  ensureUsageSchema(db);
  const store = createUsageStore(db);
  const base = {
    id: 'checkpoint-observation', source: 'checkpoint-stream', source_record_id: 'checkpoint-receipt',
    source_stream_id: 'checkpoint-stream', epoch: 'e1', sequence: 1, observation_type: 'outcome', session_id: SID,
    occurred_at: '2026-09-27T01:00:00.000Z', observed_at: '2026-09-27T01:00:00.000Z',
    checkpoint: { consumed_byte_offset: 10 },
  };
  const first = store.recordObservations([base]);
  const advanced = store.recordObservations([{ ...base, checkpoint: { consumed_byte_offset: 20 } }]);
  assert.equal(advanced.duplicates, 1);
  assert.ok(advanced.revision > first.revision);
  assert.equal(db.prepare('SELECT consumed_byte_offset FROM usage_source_checkpoints WHERE owner=? AND source_stream_id=?').get('ctm', 'checkpoint-stream').consumed_byte_offset, 20);
  assert.equal(store.recordObservations([{ ...base, status: 'changed' }]).conflicts.length, 1);
});

test('checkpoint-only batches advance the cursor and owner revision, refuse a backwards offset, and are readable by prefix', () => {
  ensureUsageSchema(db);
  const store = createUsageStore(db);
  const cp = (offset, incarnation = 'head-a:tail-a') => ({ source_stream_id: 'wp0cp:dev1:ino1', process_incarnation: incarnation, consumed_byte_offset: offset });
  const before = store.recordObservations({ observations: [], checkpoints: [] }).revision;
  const first = store.recordObservations({ observations: [], checkpoints: [cp(100)] });
  assert.equal(first.checkpoints_advanced, 1);
  assert.equal(first.inserted, 0);
  assert.equal(first.accepted, 0);
  assert.equal(first.fenced_skipped, 0);
  assert.ok(first.revision > before, 'a checkpoint advance bumps the owner revision');
  // Backwards inside the same incarnation: refused, nothing changes.
  const back = store.recordObservations({ checkpoints: [cp(40)] });
  assert.equal(back.checkpoints_advanced, 0);
  assert.equal(back.revision, first.revision);
  // Equal offset is a no-op too.
  assert.equal(store.recordObservations({ checkpoints: [cp(100)] }).checkpoints_advanced, 0);
  // A new incarnation (rewritten file) may restart from a smaller offset.
  const reset = store.recordObservations({ checkpoints: [cp(10, 'head-b:tail-b')] });
  assert.equal(reset.checkpoints_advanced, 1);
  assert.ok(reset.revision > first.revision);
  store.recordObservations({ checkpoints: [{ source_stream_id: 'wp0cp:dev1:ino2', process_incarnation: 'h:t', consumed_byte_offset: 7 }, { source_stream_id: 'other:dev1:ino3', process_incarnation: 'h:t', consumed_byte_offset: 9 }] });
  const listed = store.readCheckpoints({ sourceStreamPrefix: 'wp0cp:' });
  assert.equal(listed.available, true);
  assert.deepEqual(listed.checkpoints.map((c) => [c.source_stream_id, c.process_incarnation, c.consumed_byte_offset]), [
    ['wp0cp:dev1:ino1', 'head-b:tail-b', 10], ['wp0cp:dev1:ino2', 'h:t', 7],
  ]);
  assert.ok(listed.checkpoints.every((c) => typeof c.observed_at === 'string'));
  assert.equal(listed.has_more, false);
  const limited = store.readCheckpoints({ sourceStreamPrefix: 'wp0cp:', limit: 1 });
  assert.equal(limited.checkpoints.length, 1);
  assert.equal(limited.has_more, true);
  assert.throws(() => store.recordObservations({ checkpoints: [{ source_stream_id: 'wp0cp:x', process_incarnation: 'h:t' }] }), /consumed_byte_offset/);
  assert.throws(() => store.recordObservations({ onFenced: 'maybe' }), /onFenced/);
});

test('recordObservations options batch keeps array semantics, and onFenced skip commits the unfenced remainder', () => {
  ensureUsageSchema(db);
  const store = createUsageStore(db);
  const make = (id, prompt, extra = {}) => ({
    id, source: 'wp0-fence', source_record_id: id, observation_type: 'attempt', attempt_id: id, session_id: 'wp0-fence-session',
    origin_prompt_id: prompt, usage_final: true, content_generation: 3,
    occurred_at: '2026-09-27T00:00:00.000Z', observed_at: '2026-09-27T00:00:01.000Z', usage: { prompt_tokens: 5, completion_tokens: 1 }, ...extra,
  });
  const fenced = make('wp0-fenced', 'wp0-prompt-fenced');
  store.recordObservations([fenced]);
  store.purge({ sessionId: 'wp0-fence-session', promptIds: ['wp0-prompt-fenced'], contentGeneration: 3 });
  const cp = { source_stream_id: 'wp0fence:s', process_incarnation: 'h:t', consumed_byte_offset: 50 };
  // Default stays 'throw' and rolls the whole batch back (today's behaviour, array and options alike).
  assert.throws(() => store.recordObservations([fenced, make('wp0-ok-a', 'wp0-prompt-ok')]), /purge fence/);
  assert.throws(() => store.recordObservations({ observations: [fenced, make('wp0-ok-a', 'wp0-prompt-ok')], checkpoints: [cp] }), /purge fence/);
  assert.equal(store.listObservations({ sessionId: 'wp0-fence-session' }).observations.some((row) => row.id === 'wp0-ok-a'), false);
  assert.equal(store.readCheckpoints({ sourceStreamPrefix: 'wp0fence:' }).checkpoints.length, 0);
  const receipt = store.recordObservations({ observations: [fenced, make('wp0-ok-a', 'wp0-prompt-ok')], checkpoints: [cp], onFenced: 'skip' });
  assert.equal(receipt.inserted, 1);
  assert.equal(receipt.accepted, 1);
  assert.equal(receipt.fenced_skipped, 1);
  assert.equal(receipt.checkpoints_advanced, 1);
  assert.equal(store.readCheckpoints({ sourceStreamPrefix: 'wp0fence:' }).checkpoints[0].consumed_byte_offset, 50);
  // Replay of the same options batch is a pure no-op.
  const replay = store.recordObservations({ observations: [fenced, make('wp0-ok-a', 'wp0-prompt-ok')], checkpoints: [cp], onFenced: 'skip' });
  assert.equal(replay.inserted, 0);
  assert.equal(replay.duplicates, 1);
  assert.equal(replay.fenced_skipped, 1);
  assert.equal(replay.checkpoints_advanced, 0);
  // contentGeneration stamps rows that carry none, so a newer generation clears a fence and an older one does not.
  const bare = (id) => make(id, 'wp0-prompt-fenced', { content_generation: undefined });
  assert.equal(store.recordObservations({ observations: [bare('wp0-gen-old')], contentGeneration: 3, onFenced: 'skip' }).fenced_skipped, 1);
  assert.equal(store.recordObservations({ observations: [bare('wp0-gen-new')], contentGeneration: 4 }).inserted, 1);
});

test('usage store whole-session purge fences replay without deleting another session', () => {
  ensureUsageSchema(db);
  const store = createUsageStore(db);
  const make = (id, sessionId) => ({
    id, source: 'purge-stream', source_record_id: id, source_stream_id: `stream-${id}`, epoch: 'e1', sequence: 1,
    observation_type: 'outcome', session_id: sessionId, origin_prompt_id: `prompt-${id}`, content_generation: 7,
    occurred_at: '2026-09-27T01:00:00.000Z', observed_at: '2026-09-27T01:00:00.000Z',
  });
  const target = make('whole-session', 'session-whole');
  store.recordObservations([target, make('other-session', 'session-other')]);
  assert.equal(store.purge({ sessionId: 'session-whole', contentGeneration: 7 }).deleted, 1);
  assert.throws(() => store.recordObservations([target]), /purge fence/);
  assert.equal(store.listObservations({ sessionId: 'session-other' }).observations.length, 1);
});

test('usage summary uses reducer settlement, selected outcomes, pricing, and counter evidence', () => {
  ensureUsageSchema(db);
  const store = createUsageStore(db);
  const stamp = '2026-09-27T03:00:00.000Z';
  const attempt = (id, values) => ({ id, source: 'summary-stream', source_record_id: id, observation_type: 'attempt', attempt_id: id,
    session_id: 'summary-session', origin_prompt_id: 'summary-prompt', occurred_at: stamp, observed_at: stamp, usage_final: true,
    usage: { input_total: 2, output_total: 1, cache_read_input: 0, cache_write_input: 0 }, ...values });
  store.recordObservations([
    attempt('summary-root', { agent_run_id: 'root', served_model: 'model-a', cost_usd: 0, outcome: 'verified_success' }),
    attempt('summary-late-child', { agent_run_id: 'child', parent_agent_run_id: 'root', served_model: 'model-b', cost_usd: null }),
    { id: 'summary-child-run', source: 'summary-stream', source_record_id: 'summary-child-run', observation_type: 'agent_run', agent_run_id: 'child', parent_agent_run_id: 'root', active: true, session_id: 'summary-session', occurred_at: stamp, observed_at: stamp },
    { id: 'summary-outcome', source: 'summary-stream', source_record_id: 'summary-outcome', observation_type: 'outcome', origin_prompt_id: 'summary-prompt', outcome: 'verified_success', session_id: 'summary-session', occurred_at: stamp, observed_at: stamp },
    { id: 'counter-baseline', source: 'summary-stream', source_record_id: 'counter-baseline', observation_type: 'counter', source_stream_id: 'counter-s', scope: 'session', epoch: 'epoch-1', sequence: 1, baseline: true, session_id: 'summary-session', occurred_at: stamp, observed_at: stamp, usage: { input_total: 10, output_total: 1 } },
    { id: 'counter-next', source: 'summary-stream', source_record_id: 'counter-next', observation_type: 'counter', source_stream_id: 'counter-s', scope: 'session', epoch: 'epoch-1', sequence: 2, reset: false, session_id: 'summary-session', occurred_at: '2026-09-27T03:01:00.000Z', observed_at: stamp, usage: { input_total: 12, output_total: 2 } },
  ]);
  const summary = store.readSummary({ sessionId: 'summary-session' });
  assert.equal(summary.completeness.settlement_complete, false, 'active late child keeps summary incomplete');
  assert.equal(summary.completeness.pricing_complete, false, 'unknown price differs from explicit zero');
  assert.equal(summary.metrics.by_model['model-a'].known_estimate_usd, 0);
  assert.equal(summary.metrics.cost.outcomes.verified_success, 1);
  const counters = store.listObservations({ sessionId: 'summary-session' }).observations.filter((row) => row.observation_type === 'counter');
  assert.equal(deriveCounterIntervals(counters).intervals[0].usage.input_total, 2);
});

test('v29 migrated clone routes usage owner mutations to telemetry', async () => {
  await tempDb.withClonedDb(async () => {
    assert.ok(ctmDb.getSchemaVersion() >= 29);
    const telemetry = ctmDb.getDomainDb('telemetry');
    assert.ok(telemetry.prepare("SELECT 1 FROM sqlite_master WHERE name='usage_observations'").get());
    const result = ctmDb.runDbOwnerMutationAction('recordUsageObservations', [[{
      id: 'owner-proxy-usage', source: 'owner-proxy', source_record_id: 'owner-proxy-usage', observation_type: 'outcome',
      session_id: 'owner-proxy-session', occurred_at: '2026-09-27T04:00:00.000Z', observed_at: '2026-09-27T04:00:00.000Z',
    }]]);
    assert.equal(result.inserted, 1);
    assert.equal(telemetry.prepare('SELECT COUNT(*) AS n FROM usage_observations WHERE owner=?').get('ctm').n, 1);
  }, { dbModule: ctmDb });
});

test('usage reporting store persists immutable tariff and exact price evidence by owner', () => {
  ensureUsageSchema(db);
  ensureUsageReportingSchema(db);
  createUsageStore(db).recordObservations([{ id: 'report-price-1', source: 'report-price', source_record_id: 'report-price-1', observation_type: 'attempt', attempt_id: 'report-attempt-1', session_id: 'report-price-session', provider: 'openai', served_model: 'gpt-test', billing_dimensions: { route: 'default' }, occurred_at: '2026-09-27T04:00:00Z', observed_at: '2026-09-27T04:00:01Z', usage: { input_total: 10, output_total: 5, cache_read_input: 0, cache_write_input: 0 }, usage_shape: 'canonical' }]);
  const store = createUsageReportingStore(db, { now: () => '2026-09-27T05:00:00.000Z' });
  const snapshot = store.saveTariffSnapshot({ provider: 'openai', served_model: 'gpt-test', route: 'default', currency: 'USD',
    effective_from: '2026-09-01T00:00:00Z', effective_to: null, captured_at: '2026-09-01T00:00:00Z', source: 'catalog-v1', source_version: '1',
    rates: { ordinary_input: '1', cached_input: '0', cache_write_5m: '0', cache_write_1h: '0', cache_write_unspecified: '0', generated_output: '2' } });
  const usage = { normalization_version: '1', input_total: 10, output_total: 5, cache_read_input: 0, cache_write_input: 0 };
  const estimate = require('@memda/shared/usage-pricing').priceCanonicalUsage(usage, snapshot);
  store.savePriceEvidence({ observationId: 'report-price-1', attemptId: 'report-attempt-1', snapshot, estimate, usage });
  assert.equal(store.getPriceEvidence(['report-price-1']).evidence[0].known_estimate_decimal, '0.00002');
  assert.equal(store.getOriginalTariffForAttempt('report-attempt-1').tariff_snapshot.tariff_snapshot_id, snapshot.tariff_snapshot_id);
  assert.throws(() => store.savePriceEvidence({ observationId: 'report-price-1', snapshot, estimate: { ...estimate, known_estimate_decimal: '9' }, usage }), /match|conflict/i);
  const forgedUsage = { ...usage, input_total: 999 };
  assert.throws(() => store.savePriceEvidence({ observationId: 'report-price-1', snapshot, estimate: require('@memda/shared/usage-pricing').priceCanonicalUsage(forgedUsage, snapshot), usage: forgedUsage }), /committed canonical usage/i);
  assert.throws(() => store.savePriceEvidence({ observationId: 'report-forged', attemptId: 'report-attempt-1', snapshot, estimate: { ...estimate, credentials: 'secret' }, usage }), /match|existing owner observation/i);
  assert.equal(createUsageReportingStore(db, { owner: 'other-owner' }).getPriceEvidence(['report-price-1']).evidence.length, 0);
});

test('usage reporting store keeps export copies immutable and expires them', () => {
  ensureUsageSchema(db);
  ensureUsageReportingSchema(db);
  const base = createUsageStore(db);
  base.recordObservations([{ id: 'report-export-1', source: 'report-export', source_record_id: 'report-export-1', observation_type: 'attempt', attempt_id: 'report-export-attempt', session_id: 'report-export-session', occurred_at: '2026-09-27T06:00:00.000Z', observed_at: '2026-09-27T06:00:01.000Z', usage: { prompt_tokens: 1, completion_tokens: 1 } }]);
  const store = createUsageReportingStore(db, { now: () => '2026-09-27T07:00:00.000Z' });
  const snapshot = store.createExportSnapshot({ jobId: 'report-export-job', filters: { sessionId: 'report-export-session' }, ttlMs: 1 });
  assert.equal(snapshot.calls.length, 1);
  assert.equal(snapshot.evidence_bundle.observations[0].usage_json, undefined);
  assert.equal(store.createExportSnapshot({ jobId: 'report-export-job', filters: { sessionId: 'report-export-session' } }).reused, true);
  assert.throws(() => store.createExportSnapshot({ jobId: 'report-export-job', filters: { sessionId: 'different-session' } }), (error) => error.code === 'USAGE_REPORT_CONFLICT');
  assert.throws(() => store.createExportSnapshot({ filters: { sessionId: 'report-export-session', authorization: 'secret' } }), /unsupported export filter/i);
  assert.throws(() => store.createExportSnapshot({ filters: { from: '2026-09-27T00:00:00Z', to: '2026-09-27T00:00:00Z' } }), /half-open range/i);
  const csv = store.createExportSnapshot({ jobId: 'report-export-csv', format: 'csv', filters: { sessionId: 'report-export-session', priceView: 'original_estimate', identityRevision: 2 } });
  assert.equal(csv.format, 'csv');
  assert.equal(csv.identity_revision, 2);
  base.recordObservations([{ id: 'report-export-2', source: 'report-export', source_record_id: 'report-export-2', observation_type: 'attempt', attempt_id: 'report-export-attempt-2', session_id: 'report-export-session', occurred_at: '2026-09-27T06:00:02.000Z', observed_at: '2026-09-27T06:00:03.000Z', usage: { prompt_tokens: 1, completion_tokens: 1 } }]);
  assert.equal(store.readReportingJob('report-export-job').job.payload.calls.length, 1);
  const capped = store.createExportSnapshot({ jobId: 'report-export-capped', filters: { sessionId: 'report-export-session' }, maxRows: 1 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.calls.length, 1);
  const expired = createUsageReportingStore(db, { now: () => '2026-09-27T08:00:00.000Z' }).readReportingJob('report-export-job');
  assert.equal(expired.job.status, 'expired');
});

test('legacy CSV export retains exact price evidence and neutralizes formula labels', () => {
  const { renderCsv } = require('../lib/api/usage-reporting');
  const csv = renderCsv({ payload: { schema_version: 1, price_view: 'original_estimate', rows: [{ observation: { id: '=legacy', owner: 'ctm', observation_type: 'attempt', served_model: '+model', usage: { input_total: 1 } }, price_evidence: { view: 'original_estimate', known_estimate_decimal: '-12.5', currency: 'USD', billing_basis: 'token', tariff_snapshot_id: 'tariff-legacy', complete: true } }] } });
  assert.match(csv, /-12\.5/);
  assert.match(csv, /'=legacy/);
  assert.match(csv, /'\+model/);
  assert.match(csv, /tariff-legacy/);
});

test('schema2 export freezes canonical selected calls with complete tariff evidence', () => {
  ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const stamp = '2026-10-07T10:00:00.000Z';
  const usage = { normalization_version: '1', input_total: 10, output_total: 5, cache_read_input: 0, cache_write_input: 0 };
  createUsageStore(db).recordObservations([{
    id: 'schema2-export-observation', source: 'schema2-export-source', source_record_id: 'schema2-export-record', source_revision: 3,
    event_kind: 'source_usage', observation_type: 'attempt', attempt_id: 'schema2-export-attempt',
    session_id: 'schema2-export-session', origin_prompt_id: 'schema2-export-prompt', agent_role: 'primary', role_source: 'explicit_root_mapping',
    requested_model: 'gpt-test', requested_model_source: 'turn_configuration', served_model: 'gpt-test', served_model_source: 'response_record',
    provider: 'openai', billing_dimensions: { route: 'default', project: 'schema2-project' }, usage_final: true,
    occurred_at: stamp, observed_at: stamp, usage,
  }]);
  const store = createUsageReportingStore(db, { now: () => '2026-10-07T11:00:00.000Z' });
  const tariff = store.saveTariffSnapshot({ provider: 'openai', served_model: 'gpt-test', route: 'default', currency: 'USD',
    effective_from: '2026-10-01T00:00:00.000Z', effective_to: null, captured_at: '2026-10-01T00:00:00.000Z', source: 'schema2-catalog', source_version: '1',
    rates: { ordinary_input: '1', cached_input: '0', cache_write_5m: '0', cache_write_1h: '0', cache_write_unspecified: '0', generated_output: '2' } });
  store.savePriceEvidence({ observationId: 'schema2-export-observation', attemptId: 'schema2-export-attempt', snapshot: tariff,
    estimate: require('@memda/shared/usage-pricing').priceCanonicalUsage(usage, tariff), usage });
  const exported = store.createExportSnapshot({ jobId: 'schema2-export-job', filters: { sessionId: 'schema2-export-session', priceView: 'original_estimate' } });
  assert.equal(exported.schema_version, 2);
  assert.equal(exported.calls.length, 1);
  assert.match(exported.calls[0].canonical_call_id, /^[a-f0-9]{64}$/);
  assert.equal(exported.calls[0].source_revision, 3);
  assert.equal(exported.calls[0].agent_role, 'primary');
  assert.equal(exported.calls[0].price.tariff_snapshot_id, tariff.tariff_snapshot_id);
  assert.deepEqual(exported.tariff_snapshots, [tariff]);
  assert.equal(exported.price_view, 'original_estimate');
  assert.equal(exported.partial, false);
});

test('usage reporting store persists optimistic immutable budget revisions by owner', () => {
  ensureUsageReportingSchema(db);
  const store = createUsageReportingStore(db);
  const first = store.saveBudgetTarget({ budget_id: 'report-budget', version: 1, name: 'Report Budget', target_amount: '100', currency: 'USD',
    scope_kind: 'session', scope_identity: 'report-budget-session', period_rule: 'lifetime', effective_from: '2026-09-27T00:00:00Z' });
  assert.equal(first.version, 1);
  assert.throws(() => store.saveBudgetTarget({ ...first, version: 1 }, { expectedVersion: 1 }), (error) => error.code === 'USAGE_REPORT_CONFLICT');
  const second = store.saveBudgetTarget({ ...first, version: 2 }, { expectedVersion: 1 });
  assert.equal(store.getBudgetTarget('report-budget').target.version, 2);
  assert.equal(createUsageReportingStore(db, { owner: 'other-owner' }).listBudgetTargets().targets.length, 0);
  assert.equal(second.version, 2);
});

test('reporting purge invalidates intersecting window exports while preserving neighbor scope', () => {
  ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const us = createUsageStore(db); const stamp = '2026-09-27T10:00:00Z';
  const make = (id, prompt, session = 'purge-a') => ({ id, source: 'purge-src', source_record_id: id, observation_type: 'attempt', attempt_id: id, session_id: session, origin_prompt_id: prompt, occurred_at: stamp, observed_at: stamp, usage: { prompt_tokens: 1, completion_tokens: 1 } });
  us.recordObservations([make('purge-a1', 'prompt-a'), make('purge-b1', 'prompt-b'), make('purge-c1', 'prompt-c', 'purge-b')]);
  const store = createUsageReportingStore(db, { now: () => '2026-09-28T00:00:00Z' });
  store.createExportSnapshot({ jobId: 'window-purge', filters: { from: '2026-09-27T00:00:00Z', to: '2026-09-28T00:00:00Z' } });
  store.createExportSnapshot({ jobId: 'neighbor-purge', filters: { sessionId: 'purge-a', promptId: 'prompt-b' } });
  store.saveBudgetTarget({ budget_id: 'broad-purge', version: 1, name: 'Broad', target_amount: '1', currency: 'USD', scope_kind: 'session', scope_identity: 'purge-a', period_rule: 'lifetime' });
  store.purge({ sessionId: 'purge-a', promptIds: ['prompt-a'], contentGeneration: 1 });
  assert.equal(store.readReportingJob('window-purge').job.status, 'purged');
  assert.notEqual(store.readReportingJob('neighbor-purge').job.status, 'purged');
  assert.equal(store.getBudgetTarget('broad-purge').target.historical_evidence_gap, true);
  assert.throws(() => us.recordObservations([make('purge-a2', 'prompt-a')]), /fence|purged/i);
});

test('reporting purge marks only affected model and route budgets with historical evidence gaps', () => {
  ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const us = createUsageStore(db);
  const base = { source: 'scope-purge', session_id: 'scope-session', origin_prompt_id: 'scope-prompt', occurred_at: '2026-09-27T10:00:00Z', observed_at: '2026-09-27T10:00:00Z' };
  us.recordObservations([{ ...base, source_record_id: 'affected', observation_type: 'attempt', attempt_id: 'affected', served_model: 'model-a', usage: { input_total: 1, output_total: 1 }, accounting_metadata: { route_id: 'route-a' } }, { ...base, source_record_id: 'agent-row', observation_type: 'agent_run', agent_run_id: 'agent-row', status: 'completed' }]);
  const store = createUsageReportingStore(db);
  const target = (id, kind, identity) => store.saveBudgetTarget({ budget_id: id, version: 1, name: id, target_amount: '1', currency: 'USD', scope_kind: kind, scope_identity: identity, period_rule: 'lifetime' });
  target('model-a-budget', 'model', 'model-a'); target('model-b-budget', 'model', 'model-b'); target('route-a-budget', 'route', 'route-a'); target('route-b-budget', 'route', 'route-b');
  store.purge({ sessionId: 'scope-session', promptIds: ['scope-prompt'], contentGeneration: 1 });
  assert.equal(store.getBudgetTarget('model-a-budget').target.historical_evidence_gap, true);
  assert.equal(store.getBudgetTarget('route-a-budget').target.historical_evidence_gap, true);
  assert.equal(store.getBudgetTarget('model-b-budget').target.historical_evidence_gap, undefined);
  assert.equal(store.getBudgetTarget('route-b-budget').target.historical_evidence_gap, undefined);
  target('model-c-budget', 'model', 'model-c'); target('route-c-budget', 'route', 'route-c');
  us.recordObservations([{ ...base, source_record_id: 'unknown-attempt', observation_type: 'attempt', attempt_id: 'unknown-attempt', session_id: 'unknown-session', origin_prompt_id: 'unknown-prompt', usage: { input_total: 1, output_total: 1 } }]);
  store.purge({ sessionId: 'unknown-session', promptIds: ['unknown-prompt'], contentGeneration: 1 });
  assert.equal(store.getBudgetTarget('model-c-budget').target.historical_evidence_gap, true);
  assert.equal(store.getBudgetTarget('route-c-budget').target.historical_evidence_gap, true);
});

test('reporting purge rolls back usage, fence, price, and job when job tombstone update fails', () => {
  ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const us = createUsageStore(db); const row = { id: 'rollback-observation', source: 'rollback-src', source_record_id: 'rollback-observation', observation_type: 'attempt', attempt_id: 'rollback-attempt', session_id: 'rollback-session', origin_prompt_id: 'rollback-prompt', occurred_at: '2026-09-27T11:00:00Z', observed_at: '2026-09-27T11:00:00Z', usage: { prompt_tokens: 1, completion_tokens: 1 } }; us.recordObservations([row]);
  const store = createUsageReportingStore(db); store.createExportSnapshot({ jobId: 'rollback-job', filters: { sessionId: 'rollback-session' } });
  db.exec("CREATE TRIGGER reporting_purge_abort BEFORE UPDATE OF status ON usage_reporting_jobs WHEN NEW.status='purged' BEGIN SELECT RAISE(ABORT, 'fixture purge abort'); END");
  assert.throws(() => store.purge({ sessionId: 'rollback-session', promptIds: ['rollback-prompt'], contentGeneration: 1 }), /fixture purge abort/);
  assert.equal(us.listObservations({ sessionId: 'rollback-session' }).observations.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_purge_fences WHERE owner=? AND session_id=?').get('ctm', 'rollback-session').n, 0);
  db.exec('DROP TRIGGER reporting_purge_abort');
});

test('reporting prune removes only expired terminal jobs and unreferenced evidence', () => {
  ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const store = createUsageReportingStore(db, { now: () => '2026-10-01T00:00:00Z' });
  store.createExportSnapshot({ jobId: 'prune-expired', filters: { sessionId: 'prune-session' }, ttlMs: 1 });
  store.beginBackfillJob({ jobId: 'prune-planned', sessionId: 'prune-session', source: 'prune-source', sourceStreamId: 'prune-stream', sourceFingerprint: 'fp', parserVersion: 'v1', contentGeneration: 1 });
  const result = store.prune({ before: '2026-10-01T00:00:00Z' });
  assert.ok(result.jobs >= 1);
  assert.ok(store.listReportingJobs({ sessionId: 'prune-session' }).jobs.some((job) => job.job_id === 'prune-planned'));
});

test('backfill manifest replay, cursor identity, and terminal state are durable', () => {
  ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const store = createUsageReportingStore(db); const job = { jobId: 'backfill-replay', sessionId: 'backfill-session', source: 'backfill-source', sourceStreamId: null, sourceFingerprint: 'backfill-fp', parserVersion: 'v1', contentGeneration: null, sourceIncarnation: 'backfill-incarnation' };
  assert.equal(store.beginBackfillJob(job).status, 'planned'); assert.equal(store.beginBackfillJob(job).reused, true);
  const row = { id: 'backfill-row', source: 'backfill-source', source_record_id: 'backfill-row', source_stream_id: null, observation_type: 'attempt', attempt_id: 'backfill-row', session_id: 'backfill-session', occurred_at: '2026-09-27T12:00:00Z', observed_at: '2026-09-27T12:00:00Z', usage: { prompt_tokens: 1, completion_tokens: 1 } };
  const cursor = { byte_offset: 1, record_index: 1, source_incarnation: 'backfill-incarnation' };
  const first = store.appendBackfillBatch({ jobId: job.jobId, observations: [row], cursor, sourceFingerprint: 'backfill-fp' });
  assert.deepEqual(store.appendBackfillBatch({ jobId: job.jobId, observations: [row], cursor, sourceFingerprint: 'backfill-fp' }), first);
  assert.throws(() => store.appendBackfillBatch({ jobId: job.jobId, observations: [{ ...row, id: 'changed', source_record_id: 'changed' }], cursor, sourceFingerprint: 'backfill-fp' }), (error) => error.code === 'USAGE_REPORT_CONFLICT');
  assert.throws(() => store.appendBackfillBatch({ jobId: job.jobId, observations: [row], cursor: { ...cursor, source_incarnation: 'other' }, sourceFingerprint: 'backfill-fp' }), (error) => error.code === 'USAGE_REPORT_CONFLICT');
  assert.equal(store.setBackfillState(job.jobId, 'complete_with_gaps').status, 'complete_with_gaps');
  assert.equal(store.setBackfillState(job.jobId, 'complete_with_gaps').reused, true);
});

test('backfill restores only hash-verified frozen tariff evidence and does not advance on conflict', () => {
  const source = new Database(':memory:'); const recovered = new Database(':memory:');
  try {
    ensureUsageSchema(source); ensureUsageReportingSchema(source); ensureUsageSchema(recovered); ensureUsageReportingSchema(recovered);
    const usage = { normalization_version: '1', input_total: 2, output_total: 1, cache_read_input: 0, cache_write_input: 0 };
    createUsageStore(source).recordObservations([{ id: 'recover-observation', source: 'recover-source', source_record_id: 'recover-record', source_revision: 1, event_kind: 'source_usage', observation_type: 'attempt', attempt_id: 'recover-attempt', session_id: 'recover-session', origin_prompt_id: 'recover-prompt', provider: 'openai', served_model: 'gpt-test', served_model_source: 'response_record', billing_dimensions: { route: 'default' }, occurred_at: '2026-10-07T12:00:00.000Z', observed_at: '2026-10-07T12:00:00.000Z', usage }]);
    const origin = createUsageReportingStore(source); const snapshot = origin.saveTariffSnapshot({ provider: 'openai', served_model: 'gpt-test', route: 'default', currency: 'USD', effective_from: '2026-10-01T00:00:00.000Z', effective_to: null, captured_at: '2026-10-01T00:00:00.000Z', source: 'recover-catalog', source_version: '1', rates: { ordinary_input: '1', cached_input: '0', cache_write_5m: '0', cache_write_1h: '0', cache_write_unspecified: '0', generated_output: '1' } });
    origin.savePriceEvidence({ observationId: 'recover-observation', attemptId: 'recover-attempt', snapshot, estimate: require('@memda/shared/usage-pricing').priceCanonicalUsage(usage, snapshot), usage });
    const exported = origin.createExportSnapshot({ jobId: 'recover-export', filters: { sessionId: 'recover-session', priceView: 'original_estimate' } }).evidence_bundle;
    const store = createUsageReportingStore(recovered);
    assert.throws(() => store.beginBackfillJob({ jobId: 'bad-recover', sessionId: 'recover-session', source: 'recover-source', sourceStreamId: null, sourceFingerprint: 'recover-fingerprint', parserVersion: 'v2', contentGeneration: null, sourceIncarnation: 'recover-incarnation', evidenceBundle: { ...exported, bundle_hash: '0'.repeat(64) } }), /hash/i);
    const job = { jobId: 'recover-job', sessionId: 'recover-session', source: 'recover-source', sourceStreamId: null, sourceFingerprint: 'recover-fingerprint', parserVersion: 'v2', contentGeneration: null, sourceIncarnation: 'recover-incarnation', evidenceBundle: exported };
    store.beginBackfillJob(job);
    const cursor = { byte_offset: 1, record_index: 1, source_incarnation: job.sourceIncarnation };
    const receipt = store.appendBackfillBatch({ jobId: job.jobId, observations: exported.observations, calls: exported.calls, bundleHash: exported.bundle_hash, cursor, sourceFingerprint: job.sourceFingerprint });
    assert.equal(receipt.recovered, 1); assert.equal(store.getPriceEvidence(['recover-observation']).evidence[0].tariff_snapshot_id, snapshot.tariff_snapshot_id);
    assert.deepEqual(store.appendBackfillBatch({ jobId: job.jobId, observations: exported.observations, calls: exported.calls, bundleHash: exported.bundle_hash, cursor, sourceFingerprint: job.sourceFingerprint }), receipt);
    const changed = { ...exported.observations[0], usage: { ...usage, input_total: 9 } };
    assert.throws(() => store.appendBackfillBatch({ jobId: job.jobId, observations: [changed], calls: exported.calls, bundleHash: exported.bundle_hash, cursor: { ...cursor, byte_offset: 2, record_index: 2 }, sourceFingerprint: job.sourceFingerprint }), (error) => error.code === 'USAGE_REPORT_CONFLICT');
    assert.deepEqual(store.readReportingJob(job.jobId).job.payload.cursor, cursor);
  } finally { source.close(); recovered.close(); }
});

test('backfill fences reject only fenced prompts and pause/resume protects progress', () => {
  ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const us = createUsageStore(db); const store = createUsageReportingStore(db); const job = { jobId: 'backfill-fence', sessionId: 'backfill-fence-session', source: 'backfill-fence-source', sourceStreamId: null, sourceFingerprint: 'backfill-fence-fp', parserVersion: 'v1', contentGeneration: 2, sourceIncarnation: 'backfill-fence-inc' }; store.beginBackfillJob(job);
  us.purge({ sessionId: job.sessionId, promptIds: ['fenced-prompt'], contentGeneration: 2 });
  const base = { source: job.source, source_stream_id: null, observation_type: 'attempt', session_id: job.sessionId, occurred_at: '2026-09-27T13:00:00Z', observed_at: '2026-09-27T13:00:00Z', content_generation: 2, usage: { prompt_tokens: 1, completion_tokens: 1 } };
  const result = store.appendBackfillBatch({ jobId: job.jobId, sourceFingerprint: job.sourceFingerprint, cursor: { byte_offset: 1, record_index: 1, source_incarnation: job.sourceIncarnation }, observations: [{ ...base, id: 'fenced-row', source_record_id: 'fenced-row', attempt_id: 'fenced-row', origin_prompt_id: 'fenced-prompt' }, { ...base, id: 'healthy-row', source_record_id: 'healthy-row', attempt_id: 'healthy-row', origin_prompt_id: 'healthy-prompt' }] });
  assert.equal(result.rejected_fenced, 1); assert.equal(result.inserted, 1);
  store.setBackfillState(job.jobId, 'paused'); assert.throws(() => store.appendBackfillBatch({ jobId: job.jobId, observations: [], cursor: { byte_offset: 2, record_index: 2, source_incarnation: job.sourceIncarnation }, sourceFingerprint: job.sourceFingerprint }), /not writable/i);
  assert.equal(store.setBackfillState(job.jobId, 'running').status, 'running');
});

test('whole-session fence blocks new backfill manifests', () => {
  ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const us = createUsageStore(db); us.purge({ sessionId: 'whole-fenced-session', contentGeneration: 1 });
  const store = createUsageReportingStore(db);
  assert.throws(() => store.beginBackfillJob({ jobId: 'whole-fenced-job', sessionId: 'whole-fenced-session', source: 'whole-source', sourceStreamId: null, sourceFingerprint: 'whole-fp', parserVersion: 'v1', contentGeneration: null, sourceIncarnation: 'whole-inc' }), (error) => error.code === 'USAGE_PURGED');
});

test('partial prompt purge invalidates session-wide backfill manifests only in that session', () => {
  ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const store = createUsageReportingStore(db);
  const make = (jobId, sessionId) => ({ jobId, sessionId, source: 'purge-import-source', sourceStreamId: null, sourceFingerprint: `${jobId}-fp`, parserVersion: 'v1', contentGeneration: null, sourceIncarnation: `${jobId}-inc` });
  store.beginBackfillJob(make('purge-import-a', 'purge-import-session-a'));
  store.beginBackfillJob(make('purge-import-b', 'purge-import-session-b'));
  store.purge({ sessionId: 'purge-import-session-a', promptIds: ['purge-import-prompt'], contentGeneration: 1 });
  const purged = db.prepare('SELECT status,payload_json,session_id,prompt_id,expires_at FROM usage_reporting_jobs WHERE owner=? AND job_id=?').get('ctm', 'purge-import-a');
  assert.deepEqual(purged, { status: 'purged', payload_json: '{}', session_id: null, prompt_id: null, expires_at: null });
  assert.equal(store.readReportingJob('purge-import-a').job.status, 'purged');
  assert.equal(store.listReportingJobs({ sessionId: 'purge-import-session-b' }).jobs.find((job) => job.job_id === 'purge-import-b').status, 'planned');
});

function apiResponse() {
  return { statusCode: 200, body: '', writeHead(status) { this.statusCode = status; }, end(chunk) { this.body += String(chunk || ''); } };
}
function pricedObservation(id, occurredAt, extra = {}) {
  return {
    observation_type: 'attempt', owner: 'ctm', id, source: 'reporting-test', source_record_id: id,
    attempt_id: id, revision: 1, session_id: 'forecast-session', usage_final: true, occurred_at: occurredAt,
    observed_at: occurredAt, usage: { input_total: 1, output_total: 1 },
    price_estimate: { currency: 'USD', view: 'original_estimate', cost_basis: 'model_estimate', billing_basis: 'token', known_estimate_decimal: '1', complete: true },
    ...extra,
  };
}
function canonicalPage(rows, { has_more = false, capture_complete = false, revision = 1 } = {}) {
  const calls = rows.map((row) => ({ observation_id: row.id, canonical_call_id: `canonical-${row.id}`, source: row.source, source_record_id: row.source_record_id, source_revision: row.revision, attempt_id: row.attempt_id, session_id: row.session_id, origin_prompt_id: row.origin_prompt_id, provider: row.provider, served_model: row.served_model, occurred_at: row.occurred_at, usage_final: row.usage_final, billing_dimensions: row.billing_dimensions, usage: row.usage, price: row.price_estimate ? { amount: row.price_estimate.known_estimate_decimal, currency: row.price_estimate.currency, billing_basis: row.price_estimate.billing_basis, view: row.price_estimate.view, complete: row.price_estimate.complete } : null }));
  return { revision, calls, has_more, next_key: has_more ? ['2026-09-27T00:00:00.000Z', `next-${rows.length}`] : null, totals: { attempts: calls.length }, coverage: { capture_complete, scoped_attempts: calls.length } };
}

test('Memda reporting derives bounded timezone-aligned forecasts from complete priced daily evidence', async () => {
  const reporting = require('../lib/api/usage-reporting');
  const target = { budget_id: 'forecast-budget', version: 1, name: 'Forecast fixture', target_amount: '100', currency: 'USD', scope_kind: 'session', scope_identity: 'forecast-session', session_id: 'forecast-session', period_rule: 'fixed_interval', from: '2026-09-10T00:00:00.000Z', to: '2026-10-10T00:00:00.000Z', timezone: 'America/Los_Angeles', price_view: 'original_estimate', cost_basis: 'token' };
  const historical = Array.from({ length: 8 }, (_, day) => pricedObservation(`history-${day}`, `2026-09-${String(day + 1).padStart(2, '0')}T12:00:00.000Z`, { owner: 'memda' }));
  const queries = [];
  reporting.configure({
    getDbPath: () => 'fixture', now: () => Date.parse('2026-09-20T12:00:00.000Z'),
    requestOnActiveReadPool: async () => { throw new Error('Memda reports must use their owner route'); },
    requestJson: async (path, options) => {
      assert.equal(path, '/api/models/accounting-reporting'); assert.equal(options.method, 'POST');
      const { owner, op, args } = options.body; assert.equal(owner, 'memda');
      if (op === 'getUsageBudgetTarget') return { status: 200, json: { result: { target } } };
      assert.equal(op, 'readCanonicalUsage'); queries.push(args[0]);
      return { status: 200, json: { result: canonicalPage(args[0].filters.to === target.from ? historical : [pricedObservation('current', '2026-09-11T12:00:00.000Z', { owner: 'memda' })], { capture_complete: true }) } };
    },
  });
  const res = apiResponse();
  await reporting.handle({ method: 'GET' }, res, new URL('http://test/api/usage/budget-report?owner=memda&budget_id=forecast-budget'));
  const body = JSON.parse(res.body);
  assert.equal(res.statusCode, 200);
  assert.equal(body.report.known_spend, '1');
  assert.equal(body.report.period.timezone, 'America/Los_Angeles');
  assert.equal(body.report.forecast.coverage.complete_daily_records, 8);
  assert.equal(body.report.forecast_reason, null);
  assert.equal(body.forecast_history.complete_daily_records, 8);
  assert.equal(body.forecast_history.max_lookback_days, 31);
  assert.equal(queries.length, 2); assert.equal(queries[1].filters.to, target.from);
  assert.equal(Date.parse(target.from) - Date.parse(queries[1].filters.from), 32 * 86400000);
});

test('usage reporting compares the latest compatible billing revision with a known estimate', async () => {
  const reporting = require('../lib/api/usage-reporting');
  const reports = [
    { report_id: 'invoice-1', revision: 1, amount_decimal: '9', currency: 'USD', scope: { provider: 'openai', account_scope: 'account-1', project_id: 'project-1', session_id: 'forecast-session', served_model: 'gpt-test', billing_basis: 'token', from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' }, source: 'https://billing.example/one' },
    { report_id: 'invoice-1', revision: 2, amount_decimal: '10', currency: 'USD', scope: { provider: 'openai', account_scope: 'account-1', project_id: 'project-1', session_id: 'forecast-session', served_model: 'gpt-test', billing_basis: 'token', from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' }, source: 'https://billing.example/two' },
  ];
  const observation = pricedObservation('invoice-attempt', '2026-09-02T00:00:00.000Z', { provider: 'openai', served_model: 'gpt-test', billing_dimensions: { account_scope: 'account-1', project: 'project-1' }, price_estimate: { currency: 'USD', view: 'original_estimate', cost_basis: 'token', billing_basis: 'token', known_estimate_decimal: '8', complete: true } });
  const invoiceRows = [observation];
  reporting.configure({
    getDbPath: () => 'fixture', requestOnActiveReadPool: async (_op, payload) => payload.method === 'listUsageBillingReports' ? { reports } : canonicalPage(invoiceRows, { capture_complete: true }), requestJson: async () => ({ status: 503 }),
  });
  let res = apiResponse();
  await reporting.handle({ method: 'GET' }, res, new URL('http://test/api/usage/billing-comparison?owner=ctm&report_id=invoice-1'));
  let body = JSON.parse(res.body);
  assert.equal(res.statusCode, 200);
  assert.equal(body.comparison.comparable, true);
  assert.equal(body.reported.amount_decimal, '10');
  assert.equal(body.known_estimate.amount_decimal, '8');
  assert.equal(body.difference.amount_decimal, '-2');
  assert.equal(body.comparison_kind, 'reported_invoice_vs_known_estimate');
  assert.equal(body.coverage.complete, true);

  reports[1] = { ...reports[1], scope: { ...reports[1].scope, account_scope: null } };
  res=apiResponse();await reporting.handle({method:'GET'},res,new URL('http://test/api/usage/billing-comparison?owner=ctm&report_id=invoice-1'));
  body=JSON.parse(res.body);assert.equal(body.comparison.comparable,false);assert.deepEqual(body.comparison.reasons,['billing_scope_unverified']);
  reports[1] = { ...reports[1], scope: { ...reports[0].scope, account_scope: 'account-1' } };
  reports[1] = { ...reports[1], currency: 'EUR' };
  res = apiResponse();
  await reporting.handle({ method: 'GET' }, res, new URL('http://test/api/usage/billing-comparison?owner=ctm&report_id=invoice-1'));
  body = JSON.parse(res.body);
  assert.equal(res.statusCode, 200);
  assert.equal(body.comparison.comparable, false);
  assert.ok(body.comparison.reasons.includes('insufficient_compatible_evidence'));
  reports[1] = { ...reports[1], currency: 'USD', scope: { ...reports[1].scope, service_tier: 'priority' } };
  res = apiResponse();
  await reporting.handle({ method: 'GET' }, res, new URL('http://test/api/usage/billing-comparison?owner=ctm&report_id=invoice-1'));
  body = JSON.parse(res.body);
  assert.equal(body.comparison.comparable, false, 'an unproven service tier cannot be treated as the same priced product');
  const store = createUsageReportingStore(db);
  assert.equal(store.saveBillingReport(reports[1]).scope.service_tier, 'priority');
  assert.throws(() => store.saveBillingReport({ ...reports[1], report_id: 'unsupported-billing-scope', scope: { ...reports[1].scope, product: 'unmodeled-product' } }), /unsupported billing scope dimension/);
});

test('CTM ledger budgets preserve unknown coverage, refuse mixed revisions and reject unsupported legacy targets', async () => {
  const reporting = require('../lib/api/usage-reporting');
  const target = { budget_id: 'capture-budget', name: 'Capture fixture', target_amount: '10', currency: 'USD', scope_kind: 'session', scope_identity: 'forecast-session', session_id: 'forecast-session', period_rule: 'lifetime', price_view: 'latest_recorded', cost_basis: 'model_estimate' };
  let mixed = false; let pageNumber = 0; let evidenceReads = 0;
  const scope = 'a'.repeat(64);
  reporting.configure({ getDbPath: () => 'fixture', now: () => Date.parse('2026-09-27T01:00:00Z'),
    requestOnActiveReadPool: async (op, payload) => {
      if (op === 'readUsageReporting') { assert.equal(payload.method, 'getUsageBudgetTarget'); return { target }; }
      evidenceReads += 1;
      if (op === 'readUsageLedgerSession') return { available: true, revision: 1, scope_fingerprint: scope,
        scope: { provider_sessions: [{ session_id: 'provider-fixture', provider: 'claude', role: 'self' }], missing_mappings: [] },
        coverage: { complete: false, files_total: 1, files_current: 1 }, prompts: [] };
      assert.equal(op, 'readUsageLedgerCalls'); assert.equal(payload.expectedRevision, 1); assert.equal(payload.expectedScopeFingerprint, scope);
      pageNumber += 1;
      return { available: true, revision: mixed ? pageNumber : 1, scope_fingerprint: scope,
        calls: [{ call_key: `coverage-${pageNumber}`, session_id: 'provider-fixture', provider: 'claude', model: 'fixture-model',
          ts: Date.parse('2026-09-26T00:00:00Z'), input: 1, output: 1, output_final: 1, cost_micros: 1000000, price_version: 'fixture-price' }],
        next: mixed && pageNumber === 1 ? { before_ts: Date.parse('2026-09-26T00:00:00Z'), before_key: 'coverage-1' } : null };
    },
    requestJson: async () => { throw new Error('CTM ledger reports must not call the Memda owner'); },
  });
  let res = apiResponse();
  await reporting.handle({ method: 'GET' }, res, new URL('http://test/api/usage/budget-report?budget_id=capture-budget'));
  let body = JSON.parse(res.body);
  assert.equal(res.statusCode, 200); assert.equal(body.report.known_spend, '1');
  assert.equal(body.report.coverage_complete, false, 'priced observed rows do not prove complete capture');
  assert.equal(body.report.forecast, null); assert.equal(body.report.forecast_reason, 'insufficient_reconciled_daily_history');
  assert.equal(body.execution_effect, 'none');
  mixed = true; pageNumber = 0; res = apiResponse();
  await reporting.handle({ method: 'GET' }, res, new URL('http://test/api/usage/budget-report?budget_id=capture-budget'));
  body = JSON.parse(res.body); assert.equal(res.statusCode, 409); assert.equal(body.code, 'usage_reporting_conflict');
  assert.equal(body.report, undefined, 'no combined amount is returned from different ledger revisions');
  const beforeUnsupported = evidenceReads;
  for (const change of [
    { scope_kind: 'session', scope_identity: 'forecast-session', cost_basis: 'token' },
    { scope_kind: 'project', scope_identity: 'project-fixture', cost_basis: 'model_estimate', session_ids: ['forecast-session', 'second-session'] },
  ]) {
    Object.assign(target, change); res = apiResponse();
    await reporting.handle({ method: 'GET' }, res, new URL('http://test/api/usage/budget-report?budget_id=capture-budget'));
    body = JSON.parse(res.body); assert.equal(res.statusCode, 200); assert.equal(body.status, 'unsupported');
    assert.equal(body.report, null); assert.equal(body.execution_effect, 'none');
    assert.equal(body.reason, change.scope_kind === 'project' ? 'unsupported_ledger_scope' : 'unsupported_ledger_cost_basis');
    assert.equal(evidenceReads, beforeUnsupported, 'unsupported targets do not read usage evidence');
  }
});

test('usage purge retains a finite first fence and never weakens it', () => {
  ensureUsageSchema(db); const store=createUsageStore(db);
  const sessionId='finite-fence-session'; store.purge({sessionId,promptIds:['p'],contentGeneration:1});
  const row={id:'finite-fence-row',source:'fixture-fence',source_record_id:'finite-fence-row',observation_type:'attempt',attempt_id:'finite-fence-row',session_id:sessionId,origin_prompt_id:'p',content_generation:2,occurred_at:'2026-09-27T13:00:00Z',observed_at:'2026-09-27T13:00:00Z',usage:{input_total:1,output_total:1}};
  assert.equal(store.recordObservations([row]).inserted,1);
  store.purge({sessionId,promptIds:['p'],contentGeneration:3});store.purge({sessionId,promptIds:['p'],contentGeneration:1});
  assert.throws(()=>store.recordObservations([row]),e=>e.code==='USAGE_PURGED');
});

test('Memda project budget reads stop at the bounded evidence union before expanding more sessions', async () => {
  const reporting = require('../lib/api/usage-reporting'); let calls = 0;
  const target = { budget_id: 'bounded-project', version: 1, name: 'Fixture', target_amount: '10', currency: 'USD', scope_kind: 'project', scope_identity: 'project-fixture', session_ids: ['forecast-session','second-session'], period_rule: 'lifetime' };
  const observations = Array.from({ length: 500 }, (_, i) => pricedObservation(`bounded-row-${i}`, '2026-09-27T00:00:00Z', { owner: 'memda' }));
  reporting.configure({ getDbPath: () => 'fixture', now: () => Date.parse('2026-09-27T01:00:00Z'),
    requestOnActiveReadPool: async () => { throw new Error('Memda project reads must use their owner route'); },
    requestJson: async (path, options) => {
      assert.equal(path, '/api/models/accounting-reporting'); assert.equal(options.method, 'POST');
      const { owner, op, args } = options.body; assert.equal(owner, 'memda');
      if (op === 'getUsageBudgetTarget') return { status: 200, json: { result: { target } } };
      assert.equal(op, 'readCanonicalUsage'); assert.equal(args[0].filters.project, 'project-fixture');
      assert.equal(args[0].filters.sessionId, 'forecast-session', 'the capped first session prevents expansion into the second');
      assert.equal(args[0].limit, 500); calls++;
      const page = canonicalPage(observations, { has_more: true }); page.next_key = ['2026-09-27T00:00:00.000Z', `page-${calls}`];
      return { status: 200, json: { result: page } };
    },
  });
  const res = apiResponse(); await reporting.handle({ method: 'GET' }, res, new URL('http://test/api/usage/budget-report?owner=memda&budget_id=bounded-project'));
  assert.equal(res.statusCode, 200); assert.equal(calls, 20); assert.equal(JSON.parse(res.body).coverage.truncated, true);
  Object.assign(target, { scope_kind: 'model', scope_identity: 'fixture-model' });
  const narrowed = apiResponse(); await reporting.handle({ method: 'GET' }, narrowed, new URL('http://test/api/usage/budget-report?owner=memda&budget_id=bounded-project&session_id=foreign-session'));
  assert.equal(narrowed.statusCode, 400); assert.equal(calls, 20);
});

// The ingester looks up only the cursors of the files it is about to touch, by primary key.
test('readCheckpoints streamIds reads exactly those cursors; withState:false leaves the carry out', () => {
  const memory = new Database(':memory:');
  try {
    ensureUsageSchema(memory);
    const store = createUsageStore(memory);
    store.recordObservations({ checkpoints: ['a', 'b', 'c'].map((id, n) => ({ source_stream_id: `claude_transcript:dev:${id}`, process_incarnation: 'h:t', consumed_byte_offset: 10 + n, adapter_state: { v: 1, id } })) });
    const picked = store.readCheckpoints({ streamIds: ['claude_transcript:dev:c', 'claude_transcript:dev:a', 'claude_transcript:dev:missing', 'claude_transcript:dev:a'] });
    assert.deepEqual(picked.checkpoints.map((row) => [row.source_stream_id, row.consumed_byte_offset, row.adapter_state.id]), [['claude_transcript:dev:a', 10, 'a'], ['claude_transcript:dev:c', 12, 'c']]);
    assert.equal(picked.has_more, false);
    const lean = store.readCheckpoints({ streamIds: ['claude_transcript:dev:b'], withState: false });
    assert.equal(lean.checkpoints[0].adapter_state, null);
    assert.equal(lean.checkpoints[0].consumed_byte_offset, 11);
    assert.deepEqual(store.readCheckpoints({ streamIds: [] }).checkpoints, []);
    assert.throws(() => store.readCheckpoints({ streamIds: 'claude_transcript:dev:a' }), /streamIds must be an array/);
  } finally {
    memory.close();
  }
});

// The adapter's per-file state travels with the checkpoint row.
test('checkpoint adapter_state survives recordObservations -> readCheckpoints; oversize is dropped and counted; the array form is untouched', () => {
  const memory = new Database(':memory:');
  try {
    ensureUsageSchema(memory);
    const store = createUsageStore(memory);
    const state = { v: 1, threadId: 't-1', meta: { id: 't-1', parent_thread_id: null }, turnModels: { turn1: { model: 'gpt-6-sol', effort: 'high' } }, prevTotal: { input_tokens: 5, output_tokens: 1 }, epoch: 2, hasUsageRecords: false, fromStart: true };
    const first = store.recordObservations({ checkpoints: [{ source_stream_id: 'codex_rollout:dev:a', process_incarnation: 'h:t', consumed_byte_offset: 100, adapter_state: state }] });
    assert.equal(first.checkpoints_advanced, 1);
    assert.equal(first.checkpoints_state_dropped, 0);
    const read = store.readCheckpoints({ sourceStreamPrefix: 'codex_rollout:' });
    assert.deepEqual(read.checkpoints[0].adapter_state, state);
    assert.equal(read.checkpoints[0].consumed_byte_offset, 100);
    assert.equal(read.adapter_state_invalid, 0);

    // The state moves with the offset; a stale (smaller) offset changes neither.
    const next = { ...state, epoch: 3 };
    store.recordObservations({ checkpoints: [{ source_stream_id: 'codex_rollout:dev:a', process_incarnation: 'h:t', consumed_byte_offset: 200, adapter_state: next }] });
    store.recordObservations({ checkpoints: [{ source_stream_id: 'codex_rollout:dev:a', process_incarnation: 'h:t', consumed_byte_offset: 150, adapter_state: state }] });
    assert.deepEqual(store.readCheckpoints({ sourceStreamPrefix: 'codex_rollout:' }).checkpoints[0].adapter_state, next);

    // Oversize state (> 256 KiB): the checkpoint still advances, the state is NULL, and the drop is counted.
    const huge = { v: 1, turnModels: { pad: 'x'.repeat(257 * 1024) } };
    const dropped = store.recordObservations({ checkpoints: [{ source_stream_id: 'codex_rollout:dev:b', process_incarnation: 'h:t', consumed_byte_offset: 10, adapter_state: huge }] });
    assert.equal(dropped.checkpoints_advanced, 1);
    assert.equal(dropped.checkpoints_state_dropped, 1);
    const afterDrop = store.readCheckpoints({ sourceStreamPrefix: 'codex_rollout:dev:b' }).checkpoints[0];
    assert.equal(afterDrop.consumed_byte_offset, 10);
    assert.equal(afterDrop.adapter_state, null);
    assert.throws(() => store.recordObservations({ checkpoints: [{ source_stream_id: 'codex_rollout:dev:c', process_incarnation: 'h:t', consumed_byte_offset: 1, adapter_state: [1] }] }), /adapter_state must be an object/);

    // A damaged state column reads as no state and is counted, not thrown.
    memory.prepare("UPDATE usage_source_checkpoints SET adapter_state_json='{broken' WHERE source_stream_id='codex_rollout:dev:a'").run();
    const damaged = store.readCheckpoints({ sourceStreamPrefix: 'codex_rollout:' });
    assert.equal(damaged.checkpoints.find((row) => row.source_stream_id === 'codex_rollout:dev:a').adapter_state, null);
    assert.equal(damaged.adapter_state_invalid, 1);

    // A checkpoint without state (the Claude adapter) stores none and still reads back with adapter_state null.
    store.recordObservations({ checkpoints: [{ source_stream_id: 'claude_transcript:dev:z', process_incarnation: 'h:t', consumed_byte_offset: 7 }] });
    assert.equal(store.readCheckpoints({ sourceStreamPrefix: 'claude_transcript:' }).checkpoints[0].adapter_state, null);

    // The array-form call path is unchanged.
    const arrayForm = store.recordObservations([{ source: 'x', source_record_id: 'r1', observation_type: 'attempt', attempt_id: 'a1', usage_shape: 'openai', raw_usage: { input_tokens: 1, output_tokens: 1 }, occurred_at: '2026-10-02T21:00:00.000Z', observed_at: '2026-10-02T21:00:00.000Z' }]);
    assert.equal(arrayForm.inserted, 1);
    assert.equal(arrayForm.checkpoints_advanced, 0);
    assert.equal(arrayForm.checkpoints_state_dropped, 0);
  } finally {
    memory.close();
  }
});

test('ensureUsageSchema adds adapter_state_json to a pre-existing checkpoints table, idempotently', () => {
  const memory = new Database(':memory:');
  try {
    memory.exec('CREATE TABLE usage_source_checkpoints (owner TEXT NOT NULL, source_stream_id TEXT NOT NULL, process_incarnation TEXT NOT NULL, consumed_byte_offset INTEGER, observed_at TEXT NOT NULL, PRIMARY KEY(owner, source_stream_id))');
    memory.prepare("INSERT INTO usage_source_checkpoints VALUES ('ctm','s:old','h:t',5,'2026-10-02T21:00:00.000Z')").run();
    ensureUsageSchema(memory);
    ensureUsageSchema(memory);
    assert.ok(memory.prepare('PRAGMA table_info(usage_source_checkpoints)').all().some((column) => column.name === 'adapter_state_json'));
    const old = createUsageStore(memory).readCheckpoints({ sourceStreamPrefix: 's:' }).checkpoints[0];
    assert.equal(old.consumed_byte_offset, 5);
    assert.equal(old.adapter_state, null);
  } finally {
    memory.close();
  }
});

// The adapters' attempts, the real prompt resolver and the agent_run rows go through the real
// store, and the reducer's own settlement rules (packages/shared/usage-accounting.js) read the run rows.
// The `stopped` status settles through the reducer.
// Usage task grouping: usage_prompt_tasks storage, owner actions, purge.
function seedPromptTasks(store, session, rows) {
  store.upsertPromptTasks(session, rows.map(([id, seq, task, source]) => ({ prompt_id: id, prompt_seq: seq, rule_task_id: task, rule_source: source, rule_version: 1 })));
}
