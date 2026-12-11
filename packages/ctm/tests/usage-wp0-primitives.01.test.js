'use strict';
// Session usage truth:
//  (1) the real-shape transcript fixtures and their hand-computed expectation sidecars;
//  (2) the recursive child -> root agent-session mapping.
//
// The sidecar numbers below are arithmetic done by hand from the raw fixture lines, written as
// literals on purpose. No adapter exists yet, and re-deriving the expectations with
// a parser would only prove the parser agrees with itself. The raw-line checks here are limited
// to structural facts (line counts, which ids appear, which lines carry which output count).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { queryProviderChildRootMappings } = require('../lib/all-sessions-query');
const { createCtmTariffResolver, priceAttempt } = require('../lib/usage-tariff');
const { normalizeTokenUsage } = require('@memda/shared/usage-contract');
const { createTariffSnapshot, priceCanonicalUsage } = require('@memda/shared/usage-pricing');
const { ensureUsageSchema, createUsageStore } = require('@memda/shared/usage-store');
const { ensureUsageReportingSchema } = require('@memda/shared/usage-reporting-schema');
const { createCanonicalCallId, normalizeStructuredUsageFacts } = require('@memda/shared/usage-structured-facts');
const { createAtomicUsageWriter } = require('@memda/shared/usage-atomic-writer');
const { readCanonicalUsage } = require('@memda/shared/usage-canonical-read');
const FIXTURES = path.join(__dirname, 'fixtures', 'usage-transcripts');
const readText = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const readLines = (name) => readText(name).split('\n').filter(Boolean).map((line) => JSON.parse(line));
const readSidecar = (name) => JSON.parse(readText(name));
const ASSISTANT_USAGE_KEYS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
function atomicAttempt(id, revision = 1, extra = {}) {
  return { source: 'atomic', source_record_id: id, source_revision: revision, event_kind: 'source_usage', observation_type: 'attempt', attempt_id: `attempt-${id}`,
    session_id: 'atomic-session', occurred_at: '2026-01-01T00:00:00Z', observed_at: '2026-01-01T00:00:00Z', usage: {}, ...extra };
}
function atomicDb() { const db = new Database(':memory:'); ensureUsageSchema(db); ensureUsageReportingSchema(db); return db; }
function atomicPriceEvidence(id, revision = 1) {
  const priced = priceAttempt(createCtmTariffResolver({ fetchPricingRows: null }), { provider: 'anthropic', served_model: 'claude-fable-5-1', usage: normalizeTokenUsage({ input_tokens: 10, output_tokens: 2 }, { shape: 'anthropic' }), occurred_at: '2026-01-01T00:00:00Z' });
  return { source: 'atomic', sourceRecordId: id, sourceRevision: revision, view: 'original_estimate', snapshot: priced.tariff_snapshot, estimate: priced.price_evidence };
}
// ---------------------------------------------------------------------------------------------
// queryProviderChildRootMappings
// ---------------------------------------------------------------------------------------------
function mappingDb(rows, { ctmSessions = [] } = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT,
      thread_source TEXT, parent_agent_session_id TEXT
    );
  `);
  for (const id of ctmSessions) db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(id);
  const insert = db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, thread_source, parent_agent_session_id) VALUES (?, ?, ?, ?, ?)');
  for (const [id, ctm, provider, source, parent] of rows) insert.run(id, ctm, provider, source, parent);
  return db;
}
test('source-record purge fences upgrade from WITHOUT ROWID transactionally and preserve exact fence values', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE usage_source_record_purge_fences (
      owner TEXT NOT NULL, session_id TEXT NOT NULL, source TEXT NOT NULL, source_record_id TEXT NOT NULL,
      content_generation INTEGER, fenced_at TEXT NOT NULL,
      PRIMARY KEY(owner,session_id,source,source_record_id)
    ) WITHOUT ROWID`);
    db.prepare('INSERT INTO usage_source_record_purge_fences VALUES (?,?,?,?,?,?)')
      .run('ctm', 'session-A', 'claude_transcript', 'record-A', 17, '2026-10-09T12:34:56.789Z');

    ensureUsageSchema(db);
    const tableSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='usage_source_record_purge_fences'").get().sql;
    assert.doesNotMatch(tableSql, /WITHOUT\s+ROWID/i);
    assert.deepEqual(db.prepare('SELECT rowid, * FROM usage_source_record_purge_fences').get(), {
      rowid: 1, owner: 'ctm', session_id: 'session-A', source: 'claude_transcript', source_record_id: 'record-A',
      content_generation: 17, fenced_at: '2026-10-09T12:34:56.789Z',
    });
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='usage_source_record_purge_fences__rowid_upgrade'").get(), undefined,
      'transactional upgrade must not leave its temporary legacy name behind');
    ensureUsageSchema(db);
    assert.equal(db.prepare('SELECT count(*) AS n FROM usage_source_record_purge_fences').get().n, 1);
  } finally { db.close(); }
});
test('source-record purge fence schema upgrade rolls back without changing the old table on failure', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE usage_source_record_purge_fences (
      owner TEXT NOT NULL, session_id TEXT NOT NULL, source TEXT NOT NULL, source_record_id TEXT NOT NULL,
      content_generation INTEGER, fenced_at TEXT NOT NULL,
      PRIMARY KEY(owner,session_id,source,source_record_id)
    ) WITHOUT ROWID`);
    db.prepare('INSERT INTO usage_source_record_purge_fences VALUES (?,?,?,?,?,?)')
      .run('ctm', 'session-A', 'claude_transcript', 'record-A', 17, '2026-10-09T12:34:56.789Z');
    const failingDb = new Proxy(db, {
      get(target, property) {
        if (property === 'exec') return (sql) => {
          if (/INSERT INTO usage_source_record_purge_fences\s*\(/i.test(sql)) throw new Error('injected fence-copy failure');
          return target.exec(sql);
        };
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    assert.throws(() => ensureUsageSchema(failingDb), /injected fence-copy failure/);
    const tableSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='usage_source_record_purge_fences'").get().sql;
    assert.match(tableSql, /WITHOUT\s+ROWID/i);
    assert.deepEqual(db.prepare('SELECT * FROM usage_source_record_purge_fences').get(), {
      owner: 'ctm', session_id: 'session-A', source: 'claude_transcript', source_record_id: 'record-A',
      content_generation: 17, fenced_at: '2026-10-09T12:34:56.789Z',
    });
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='usage_source_record_purge_fences__rowid_upgrade'").get(), undefined,
      'rollback must not leave its temporary legacy name behind');
  } finally { db.close(); }
});
// ---------------------------------------------------------------------------------------------
// claude-main.jsonl
//
//   attempt  message id                  model             in  out(final)  cache_read  cc   (5m/1h)
//   M1       msg_01FixtureMainAaaa0001   claude-fable-5-1   10   200        5000       300  (100/200)   1 line
//   M2       msg_01FixtureMainAaaa0002   claude-fable-5-1   20   300        6000         0  (0/0)       4 lines, output 1,40,120,300
//   M3       msg_01FixtureMainAaaa0003   claude-opus-5       5    50         100      1000  (0/1000)    2 identical lines
//   M4       msg_01FixtureMainAaaa0004   claude-fable-5-1    7    70           0         0  (0/0)       1 line
//   fable = M1+M2+M4: in 10+20+7=37, out 200+300+70=570, cache_read 5000+6000+0=11000, cc 300
//   opus  = M3:       in 5, out 50, cache_read 100, cc 1000 (all 1h)
//   excluded: the <synthetic> API-error record and the msg_x/x harness record (excluded_synthetic 2),
//             one real-model msg_ record without requestId (excluded_no_request_id 1).
// ---------------------------------------------------------------------------------------------
test('claude-main.jsonl: the sidecar matches hand-computed attempts, per-model sums and exclusions', () => {
  const sidecar = readSidecar('claude-main.expected.json');
  assert.deepEqual(sidecar, {
    fixture: 'claude-main.jsonl', provider: 'claude', cli_version: '2.1.288', line_count: 21, assistant_lines: 11, expected_attempts: 4,
    attempt_ids: [
      'claude:msg_01FixtureMainAaaa0001:req_011FixtureMainAaaa0001', 'claude:msg_01FixtureMainAaaa0002:req_011FixtureMainAaaa0002',
      'claude:msg_01FixtureMainAaaa0003:req_011FixtureMainAaaa0003', 'claude:msg_01FixtureMainAaaa0004:req_011FixtureMainAaaa0004',
    ],
    by_model: {
      'claude-fable-5-1': { attempts: 3, input_tokens: 37, output_tokens: 570, cache_read_input_tokens: 11000, cache_creation_input_tokens: 300, cache_creation_5m: 100, cache_creation_1h: 200 },
      'claude-opus-5': { attempts: 1, input_tokens: 5, output_tokens: 50, cache_read_input_tokens: 100, cache_creation_input_tokens: 1000, cache_creation_5m: 0, cache_creation_1h: 1000 },
    },
    diagnostics: { excluded_synthetic: 2, excluded_no_request_id: 1, replay_skipped: 0, parse_errors: 0 },
    open_message_at_eof: false,
    growing_message: { message_id: 'msg_01FixtureMainAaaa0002', lines: 4, output_by_line: [1, 40, 120, 300], final_output: 300 },
  });

  const records = readLines('claude-main.jsonl');
  assert.equal(records.length, sidecar.line_count);
  const assistants = records.filter((r) => r.type === 'assistant');
  assert.equal(assistants.length, sidecar.assistant_lines);
  assert.ok(records.every((r) => r.type !== 'assistant' || r.version === sidecar.cli_version), 'cli version is recorded on every assistant line');
  // Which message ids occur, and on how many lines.
  const lines = new Map();
  for (const r of assistants) lines.set(r.message.id, (lines.get(r.message.id) || 0) + 1);
  assert.deepEqual([...lines], [
    ['msg_01FixtureMainAaaa0001', 1], ['msg_01FixtureMainAaaa0002', 4], ['00000000-0000-4000-8000-000000000099', 1],
    ['msg_x', 1], ['msg_01FixtureMainNoReq0001', 1], ['msg_01FixtureMainAaaa0003', 2], ['msg_01FixtureMainAaaa0004', 1],
  ]);
  // The growing message: output_tokens per line, only that field differs.
  const m2 = assistants.filter((r) => r.message.id === 'msg_01FixtureMainAaaa0002');
  assert.deepEqual(m2.map((r) => r.message.usage.output_tokens), sidecar.growing_message.output_by_line);
  assert.equal(new Set(m2.map((r) => r.requestId)).size, 1);
  assert.equal(new Set(m2.map((r) => JSON.stringify({ ...r.message.usage, output_tokens: 0, iterations: 0 }))).size, 1);
  // The two-line message repeats identical usage, as real main files do.
  const m3 = assistants.filter((r) => r.message.id === 'msg_01FixtureMainAaaa0003');
  assert.deepEqual(m3[0].message.usage, m3[1].message.usage);
  // Exclusion cases are real shapes: synthetic (plain UUID id, <synthetic> model, zero tokens), harness (msg_x / x), no requestId.
  const byId = (id) => assistants.find((r) => r.message.id === id);
  const synthetic = byId('00000000-0000-4000-8000-000000000099');
  assert.equal(synthetic.message.model, '<synthetic>');
  assert.equal(synthetic.isApiErrorMessage, true);
  assert.ok(ASSISTANT_USAGE_KEYS.every((key) => synthetic.message.usage[key] === 0));
  assert.equal(byId('msg_x').message.model, 'x');
  assert.ok(byId('msg_x').message.usage.output_tokens > 0, 'the harness record is excluded by its model, not by zero tokens');
  assert.equal(Object.hasOwn(byId('msg_01FixtureMainNoReq0001'), 'requestId'), false);
  assert.ok(assistants.filter((r) => !Object.hasOwn(r, 'requestId')).length === 1, 'exactly one record lacks a requestId');
  // 1h and 5m cache writes are both present and split.
  assert.deepEqual(byId('msg_01FixtureMainAaaa0001').message.usage.cache_creation, { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 });
  assert.deepEqual(m3[0].message.usage.cache_creation, { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 });
  // The last record is a non-assistant successor, so no response is still open at EOF.
  assert.notEqual(records[records.length - 1].type, 'assistant');
  // Non-assistant noise a parser must walk past.
  const types = new Set(records.map((r) => r.type));
  for (const t of ['user', 'system', 'queue-operation', 'cost-state', 'file-history-snapshot']) assert.ok(types.has(t), `${t} line present`);
  // Ids use the real prefixes.
  assert.ok(assistants.filter((r) => r.requestId).every((r) => r.requestId.startsWith('req_')));
  assert.ok(records.flatMap((r) => (Array.isArray(r.message?.content) ? r.message.content : [])).filter((b) => b.type === 'tool_use').every((b) => b.id.startsWith('toolu_')));
});
// ---------------------------------------------------------------------------------------------
// claude-subagent.jsonl (+ .meta.json), agentId a1b2c3d4e5f607182
//
//   replay   msg_01FixtureMainAaaa0001 under req_011FixtureSubReplay0001 (parent's M1, different requestId) -> replay_skipped 1
//   S1       msg_01FixtureSubAaaa0001  claude-fable-5-1  in 3  out 20,150,400 (3 lines, final 400)  cache_read 800   cc 0
//   S2       msg_01FixtureSubAaaa0002  claude-opus-5     in 2  out 90          cache_read 400           cc 50 (50/0)
//   fable = S1: in 3, out 400, cache_read 800.  opus = S2: in 2, out 90, cache_read 400, cc 50.
// ---------------------------------------------------------------------------------------------
test('claude-subagent.jsonl: replayed parent message, distinct own responses, meta tool_use link', () => {
  const sidecar = readSidecar('claude-subagent.expected.json');
  assert.deepEqual(sidecar, {
    fixture: 'claude-subagent.jsonl', meta: 'claude-subagent.meta.json', provider: 'claude', cli_version: '2.1.288',
    agent_id: 'a1b2c3d4e5f607182', agent_run_id: 'claude:a1b2c3d4e5f607182', line_count: 8, assistant_lines: 5,
    known_main_message_ids: ['msg_01FixtureMainAaaa0001'], expected_attempts: 2,
    attempt_ids: ['claude:msg_01FixtureSubAaaa0001:req_011FixtureSubAaaa0001', 'claude:msg_01FixtureSubAaaa0002:req_011FixtureSubAaaa0002'],
    by_model: {
      'claude-fable-5-1': { attempts: 1, input_tokens: 3, output_tokens: 400, cache_read_input_tokens: 800, cache_creation_input_tokens: 0, cache_creation_5m: 0, cache_creation_1h: 0 },
      'claude-opus-5': { attempts: 1, input_tokens: 2, output_tokens: 90, cache_read_input_tokens: 400, cache_creation_input_tokens: 50, cache_creation_5m: 50, cache_creation_1h: 0 },
    },
    diagnostics: { excluded_synthetic: 0, excluded_no_request_id: 0, replay_skipped: 1, parse_errors: 0 },
    open_message_at_eof: false,
    growing_message: { message_id: 'msg_01FixtureSubAaaa0001', lines: 3, output_by_line: [20, 150, 400], final_output: 400 },
  });
  const records = readLines('claude-subagent.jsonl');
  assert.equal(records.length, sidecar.line_count);
  assert.ok(records.every((r) => r.isSidechain === true && r.agentId === sidecar.agent_id), 'every subagent record is a sidechain record with its agentId');
  assert.equal(records[0].parentUuid, null, 'the first subagent record has parentUuid null');
  const assistants = records.filter((r) => r.type === 'assistant');
  assert.equal(assistants.length, sidecar.assistant_lines);
  // The replay: same message id as the parent's M1, different requestId, same usage.
  const mainM1 = readLines('claude-main.jsonl').find((r) => r.message?.id === sidecar.known_main_message_ids[0]);
  const replay = assistants.find((r) => r.message.id === sidecar.known_main_message_ids[0]);
  assert.notEqual(replay.requestId, mainM1.requestId);
  assert.deepEqual(replay.message.usage, mainM1.message.usage);
  // The growing message: earlier lines carry stop_reason null and a smaller output_tokens; the last has the largest.
  const s1 = assistants.filter((r) => r.message.id === sidecar.growing_message.message_id);
  assert.deepEqual(s1.map((r) => r.message.usage.output_tokens), sidecar.growing_message.output_by_line);
  assert.deepEqual(s1.map((r) => r.message.stop_reason), [null, null, 'tool_use']);
  assert.notEqual(records[records.length - 1].type, 'assistant');
  // meta.json: the spawning tool_use is the parent's Agent block, and the parent's tool_result names this agent.
  const meta = JSON.parse(readText('claude-subagent.meta.json'));
  for (const key of ['agentType', 'description', 'toolUseId', 'spawnDepth', 'model', 'parentAgentId', 'isFork', 'stoppedByUser', 'name']) assert.ok(Object.hasOwn(meta, key), `meta.${key}`);
  const mainRecords = readLines('claude-main.jsonl');
  const toolUse = mainRecords.flatMap((r) => (Array.isArray(r.message?.content) ? r.message.content : [])).find((b) => b.type === 'tool_use' && b.id === meta.toolUseId);
  assert.equal(toolUse.name, 'Agent');
  const toolResult = mainRecords.find((r) => r.toolUseResult && r.message.content[0].tool_use_id === meta.toolUseId);
  assert.equal(toolResult.toolUseResult.agentId, sidecar.agent_id);
});
// ---------------------------------------------------------------------------------------------
// codex-root-0160.jsonl (CLI 0.160.0, thread ...0001)
//
//   resp_FixtureRoot0001  turn A  gpt-6-sol    in 1000 cached  800 w 0 out 100 reas  20 total 1100
//   resp_FixtureRoot0002  turn A  gpt-6-sol    in 2000 cached 1900 w 0 out  50 reas   0 total 2050
//   resp_FixtureRoot0003  turn B  gpt-6.1-sol  in 5000 cached 4000 w 0 out 300 reas 100 total 5300
//   gpt-6-sol    = 0001+0002: in 3000, cached 2700, out 150, reas 20, total 3150
//   gpt-6.1-sol  = 0003
//   6 token_count lines (2 duplicates, 1 compaction recompute with last input/output 0) are ignored: the file has records.
//   counter residual: 1100+2050+5300 = 8450 = last total_token_usage.total_tokens -> 0
// ---------------------------------------------------------------------------------------------
test('codex-root-0160.jsonl: records join turn_context models; token_count lines add nothing', () => {
  const sidecar = readSidecar('codex-root-0160.expected.json');
  assert.deepEqual(sidecar, {
    fixture: 'codex-root-0160.jsonl', provider: 'codex', cli_version: '0.160.0', thread_id: '0190aaaa-0000-7000-8000-000000000001',
    line_count: 18, token_usage_record_lines: 3, token_count_lines_ignored: 6, expected_attempts: 3,
    attempt_ids: ['codex:resp_FixtureRoot0001', 'codex:resp_FixtureRoot0002', 'codex:resp_FixtureRoot0003'],
    by_model: {
      'gpt-6-sol': { attempts: 2, input_tokens: 3000, cached_input_tokens: 2700, cache_write_input_tokens: 0, output_tokens: 150, reasoning_output_tokens: 20, total_tokens: 3150 },
      'gpt-6.1-sol': { attempts: 1, input_tokens: 5000, cached_input_tokens: 4000, cache_write_input_tokens: 0, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 5300 },
    },
    diagnostics: { foreign_thread_skipped: 0, model_join_miss: 0 },
    last_total_token_usage: { input_tokens: 8000, cached_input_tokens: 6700, cache_write_input_tokens: 0, output_tokens: 450, reasoning_output_tokens: 120, total_tokens: 8450 },
    counter_vs_records_residual_tokens: 0,
  });
  const records = readLines('codex-root-0160.jsonl');
  assert.equal(records.length, sidecar.line_count);
  assert.equal(records[0].type, 'session_meta');
  assert.equal(records[0].payload.cli_version, sidecar.cli_version);
  assert.equal(records[0].payload.id, sidecar.thread_id);
  assert.equal(Object.hasOwn(records[0].payload, 'model'), false, 'session_meta carries no model');
  const usageRecords = records.filter((r) => r.type === 'token_usage_record');
  assert.equal(usageRecords.length, sidecar.token_usage_record_lines);
  assert.deepEqual(usageRecords.map((r) => `codex:${r.payload.response_id}`), sidecar.attempt_ids);
  assert.ok(usageRecords.every((r) => r.payload.thread_id === sidecar.thread_id));
  const counts = records.filter((r) => r.type === 'event_msg' && r.payload.type === 'token_count');
  assert.equal(counts.length, sidecar.token_count_lines_ignored);
  // Two verbatim duplicates and one compaction recompute (last input and output both 0).
  const totals = counts.map((r) => JSON.stringify(r.payload.info.total_token_usage));
  assert.equal(totals.length - new Set(totals).size, 2);
  assert.equal(counts.filter((r) => r.payload.info.last_token_usage.input_tokens === 0 && r.payload.info.last_token_usage.output_tokens === 0).length, 1);
  assert.deepEqual(counts[counts.length - 1].payload.info.total_token_usage, sidecar.last_total_token_usage);
  // Model join: each record's turn_id has a turn_context, and the two models come from distinct turns.
  const turnModels = new Map(records.filter((r) => r.type === 'turn_context').map((r) => [r.payload.turn_id, r.payload.model]));
  assert.deepEqual(usageRecords.map((r) => turnModels.get(r.payload.turn_id)), ['gpt-6-sol', 'gpt-6-sol', 'gpt-6.1-sol']);
  assert.ok(usageRecords.every((r) => r.payload.response_id.startsWith('resp_')));
  // cached ⊂ input and reasoning ⊂ output on every record (the shape's own invariants).
  assert.ok(usageRecords.every((r) => r.payload.usage.cached_input_tokens <= r.payload.usage.input_tokens && r.payload.usage.reasoning_output_tokens <= r.payload.usage.output_tokens));
});
// ---------------------------------------------------------------------------------------------
// codex-child.jsonl (CLI 0.160.0, thread ...0002, parent ...0001)
//
//   copied parent record resp_FixtureRoot0003 (payload.thread_id = parent) -> foreign_thread_skipped 1
//   resp_FixtureChild0001  gpt-5.6-terra  in 700 cached 500 w 0 out 40 reas 10 total  740
//   resp_FixtureChild0002  gpt-5.6-terra  in 900 cached 800 w 0 out 60 reas  0 total  960
//   gpt-5.6-terra = in 1600, cached 1300, out 100, reas 10, total 1700
// ---------------------------------------------------------------------------------------------
test('codex-child.jsonl: a copied parent record is foreign; the child own records are the attempts', () => {
  const sidecar = readSidecar('codex-child.expected.json');
  assert.deepEqual(sidecar, {
    fixture: 'codex-child.jsonl', provider: 'codex', cli_version: '0.160.0', thread_id: '0190aaaa-0000-7000-8000-000000000002',
    parent_thread_id: '0190aaaa-0000-7000-8000-000000000001', line_count: 7, token_usage_record_lines: 3, expected_attempts: 2,
    attempt_ids: ['codex:resp_FixtureChild0001', 'codex:resp_FixtureChild0002'],
    by_model: { 'gpt-5.6-terra': { attempts: 2, input_tokens: 1600, cached_input_tokens: 1300, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 10, total_tokens: 1700 } },
    diagnostics: { foreign_thread_skipped: 1, model_join_miss: 0 },
    last_event_msg: 'task_complete',
  });
  const records = readLines('codex-child.jsonl');
  assert.equal(records.length, sidecar.line_count);
  const metaPayload = records[0].payload;
  assert.equal(metaPayload.id, sidecar.thread_id);
  assert.equal(metaPayload.parent_thread_id, sidecar.parent_thread_id);
  assert.equal(metaPayload.thread_source, 'subagent');
  assert.equal(metaPayload.source.subagent.thread_spawn.parent_thread_id, sidecar.parent_thread_id);
  assert.equal(metaPayload.cli_version, sidecar.cli_version);
  const usageRecords = records.filter((r) => r.type === 'token_usage_record');
  assert.equal(usageRecords.length, sidecar.token_usage_record_lines);
  const own = usageRecords.filter((r) => r.payload.thread_id === sidecar.thread_id);
  const foreign = usageRecords.filter((r) => r.payload.thread_id !== sidecar.thread_id);
  assert.deepEqual(own.map((r) => `codex:${r.payload.response_id}`), sidecar.attempt_ids);
  assert.equal(foreign.length, 1);
  assert.equal(foreign[0].payload.thread_id, sidecar.parent_thread_id);
  // The copied record is the parent's record verbatim (same response id and usage as in the root fixture).
  const rootRecord = readLines('codex-root-0160.jsonl').filter((r) => r.type === 'token_usage_record').find((r) => r.payload.response_id === foreign[0].payload.response_id);
  assert.deepEqual(foreign[0].payload, rootRecord.payload);
  // The child's turn belongs to the root's turn B.
  const ctx = records.find((r) => r.type === 'turn_context');
  assert.equal(ctx.payload.model, 'gpt-5.6-terra');
  assert.equal(ctx.payload.root_turn_id, rootRecord.payload.turn_id);
  const lastEvent = [...records].reverse().find((r) => r.type === 'event_msg');
  assert.equal(lastEvent.payload.type, sidecar.last_event_msg);
});
// ---------------------------------------------------------------------------------------------
// codex-legacy-tc.jsonl (CLI 0.155.1: token_count lines only). 1-based line numbers:
//   4  total 1100 (in 1000 cached 800 out 100 reas 20)              attempt = last (1100 = 1100-0)             gpt-6-sol
//   5  verbatim repeat of line 4                                     duplicate_token_count
//   6  total 3250, last 2150 (in 2000 cached 1800 out 150 reas 10)  attempt = last (2150 = 3250-1100)          gpt-6-sol
//   7  total 1320 < 3250                                             counter reset (epoch 2), no attempt
//   11 total 2420, last 1100 (in 1000 cached 800 out 100 reas 15)   attempt = last (1100 = 2420-1320)          gpt-6.1-sol (turn_context line 10)
//   12 total 2960, last 430                                          430 != 2960-2420=540 -> component difference
//      in 2700-2200=500, cached 2100-1700=400, out 260-220=40, reas 30-25=5, total 540                         gpt-6.1-sol
//   gpt-6-sol    = in 1000+2000=3000, cached 800+1800=2600, out 100+150=250, reas 20+10=30, total 1100+2150=3250
//   gpt-6.1-sol  = in 1000+500=1500,  cached 800+400=1200,  out 100+40=140,  reas 15+5=20,  total 1100+540=1640
// ---------------------------------------------------------------------------------------------
test('codex-legacy-tc.jsonl: counter-only file with one duplicate and one decrease', () => {
  const sidecar = readSidecar('codex-legacy-tc.expected.json');
  assert.deepEqual(sidecar, {
    fixture: 'codex-legacy-tc.jsonl', provider: 'codex', cli_version: '0.155.1', thread_id: '0190aaaa-0000-7000-8000-000000000003',
    line_count: 12, token_usage_record_lines: 0, token_count_lines: 6, expected_attempts: 4, attempt_lines: [4, 6, 11, 12],
    delta_source: ['last', 'last', 'last', 'component_difference'],
    by_model: {
      'gpt-6-sol': { attempts: 2, input_tokens: 3000, cached_input_tokens: 2600, cache_write_input_tokens: 0, output_tokens: 250, reasoning_output_tokens: 30, total_tokens: 3250 },
      'gpt-6.1-sol': { attempts: 2, input_tokens: 1500, cached_input_tokens: 1200, cache_write_input_tokens: 0, output_tokens: 140, reasoning_output_tokens: 20, total_tokens: 1640 },
    },
    diagnostics: { foreign_thread_skipped: 0, duplicate_token_count: 1, recompute_skipped: 0, counter_resets: 1 },
    reset_line: 7, epochs: 2,
    last_total_token_usage: { input_tokens: 2700, cached_input_tokens: 2100, cache_write_input_tokens: 0, output_tokens: 260, reasoning_output_tokens: 30, total_tokens: 2960 },
  });
  const records = readLines('codex-legacy-tc.jsonl');
  assert.equal(records.length, sidecar.line_count);
  assert.equal(records[0].payload.cli_version, sidecar.cli_version);
  assert.equal(records.some((r) => r.type === 'token_usage_record'), false);
  const countLines = records.map((r, index) => [index + 1, r]).filter(([, r]) => r.type === 'event_msg' && r.payload.type === 'token_count');
  assert.deepEqual(countLines.map(([line]) => line), [4, 5, 6, 7, 11, 12]);
  assert.equal(countLines.length, sidecar.token_count_lines);
  const total = (line) => records[line - 1].payload.info.total_token_usage.total_tokens;
  assert.deepEqual(records[3].payload.info.total_token_usage, records[4].payload.info.total_token_usage, 'line 5 repeats line 4');
  assert.ok(total(7) < total(6), 'line 7 is the one decrease');
  assert.deepEqual([total(4), total(6), total(7), total(11), total(12)], [1100, 3250, 1320, 2420, 2960]);
  assert.equal(records[10].payload.info.last_token_usage.total_tokens, total(11) - total(7), 'line 11 delta is taken from the post-reset baseline');
  assert.notEqual(records[11].payload.info.last_token_usage.total_tokens, total(12) - total(11), 'line 12 is the mismatched case');
  assert.deepEqual(records[11].payload.info.total_token_usage, sidecar.last_total_token_usage);
  assert.equal(records[2].payload.model, 'gpt-6-sol');
  assert.equal(records[9].payload.model, 'gpt-6.1-sol');
});
// The fixture's M1 record is the Anthropic usage example (10 / 200 / 5000 / 300 = 100 5m + 200 1h):
// real-shape usage in, exact decimal estimate out, with the seed as the only tariff source.
test('the claude-main.jsonl M1 record prices end to end through the CTM tariff resolver (seed tariff)', () => {
  const m1 = readLines('claude-main.jsonl').find((r) => r.message?.id === 'msg_01FixtureMainAaaa0001');
  const usage = normalizeTokenUsage(m1.message.usage, { shape: 'anthropic' });
  assert.equal(usage.cache_write_5m_input, 100);
  assert.equal(usage.cache_write_1h_input, 200);
  const priced = priceAttempt(createCtmTariffResolver({ fetchPricingRows: null }), { provider: 'anthropic', served_model: m1.message.model, usage, occurred_at: m1.timestamp });
  // claude-fable-5-1 seed per million: in 10, out 50, cache read 0.25, 5m write 12.5, 1h write 20 (2 x input):
  // 10x10 + 200x50 + 5000x0.25 + 100x12.5 + 200x20 = 100 + 10000 + 1250 + 1250 + 4000 = 16600 -> $0.0166.
  assert.equal(priced.cost_usd, 0.0166);
  assert.equal(priced.pricing_basis, 'estimate');
  assert.equal(priced.tariff_source, 'seed');
  assert.deepEqual(priced.derived_rates, ['cache_write_1h']);
  const unknown = priceAttempt(createCtmTariffResolver({ fetchPricingRows: null }), { provider: 'anthropic', served_model: 'x', usage, occurred_at: m1.timestamp });
  assert.equal(unknown.cost_usd, null);
  assert.equal(unknown.pricing_basis, 'unknown');
});
test('structured usage facts derive call identity and reject malformed evidence', () => {
  const callId = createCanonicalCallId('ctm', 'fixture', 'record-1');
  assert.match(callId, /^[a-f0-9]{64}$/);
  const facts = normalizeStructuredUsageFacts('ctm', {
    source: 'fixture', source_record_id: 'record-1', source_revision: 2,
    event_kind: 'source_usage', agent_role: 'primary', role_source: 'member_kind',
    requested_model_source: 'api_request', served_model_source: 'response_record',
    billing_dimensions: { route: 'standard', inference_geo: 'us' }, currency: 'USD',
    known_cost_decimal: '0.0166', pricing_complete: true, evidence_schema_version: 1,
  });
  assert.equal(facts.canonical_call_id, callId);
  assert.deepEqual(facts.billing_dimensions, { route: 'standard', inference_geo: 'us' });
  assert.throws(() => normalizeStructuredUsageFacts('ctm', { source: 'fixture', source_record_id: 'record-1', canonical_call_id: 'wrong' }), /canonical_call_id/);
  for (const raw of [
    { source_revision: 0 }, { event_kind: 'made_up' }, { currency: 'usdollars' },
    { known_cost_decimal: '-1' }, { billing_dimensions: { unbounded: 'x' } },
  ]) assert.throws(() => normalizeStructuredUsageFacts('ctm', { source: 'fixture', source_record_id: 'record-1', ...raw }));
});
test('upgrades legacy usage schema and round-trips structured attempt and invocation facts', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE usage_observations (
    owner TEXT NOT NULL, observation_id TEXT NOT NULL, source_record_id TEXT NOT NULL, source TEXT NOT NULL, observation_type TEXT NOT NULL,
    source_stream_id TEXT, epoch TEXT, sequence INTEGER, revision INTEGER NOT NULL, attempt_id TEXT, logical_call_id TEXT, response_id TEXT, session_id TEXT,
    origin_prompt_id TEXT, execution_id TEXT, agent_run_id TEXT, parent_agent_run_id TEXT, provider TEXT, requested_model TEXT, served_model TEXT,
    feature TEXT, status TEXT, outcome TEXT, scope TEXT, retry_of TEXT, reset INTEGER, baseline INTEGER, usage_final INTEGER,
    correction INTEGER NOT NULL DEFAULT 0, correction_reason TEXT, active INTEGER, occurred_at TEXT NOT NULL, observed_at TEXT NOT NULL,
    cost_usd REAL, pricing_basis TEXT, content_generation INTEGER, usage_json TEXT NOT NULL, cache_json TEXT, accounting_metadata_json TEXT,
    PRIMARY KEY(owner, observation_id), UNIQUE(owner, source, source_record_id, revision)
  );
  CREATE TABLE usage_task_consumer_state (
    consumer TEXT PRIMARY KEY CHECK(length(consumer) BETWEEN 1 AND 64),
    conversation_epoch TEXT NOT NULL CHECK(length(conversation_epoch) BETWEEN 1 AND 512),
    last_event_id INTEGER NOT NULL CHECK(last_event_id>=0),
    in_progress_session_id TEXT, after_position_key TEXT, after_turn_id TEXT, open_task_turn_id TEXT, previous_turn_id TEXT,
    sweep_mode TEXT NOT NULL DEFAULT 'none' CHECK(sweep_mode IN ('none','all')),
    sweep_after_session_id TEXT, sweep_target_event_id INTEGER, session_scan_id TEXT, updated_at_ms INTEGER NOT NULL
  )`);
  db.prepare("INSERT INTO usage_observations (owner,observation_id,source_record_id,source,observation_type,revision,attempt_id,occurred_at,observed_at,usage_json) VALUES ('ctm','old','old','fixture','attempt',1,'old','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','{}')").run();
  ensureUsageSchema(db); ensureUsageSchema(db);
  const taskCursorColumns = db.prepare('PRAGMA table_info(usage_task_consumer_state)').all().map((row) => row.name);
  assert.equal(taskCursorColumns.includes('priority_session_id'), true, 'pre-priority task cursors upgrade through ensureUsageSchema');
  assert.equal(db.prepare('PRAGMA table_info(usage_task_consumer_state)').all().filter((row) => row.name === 'priority_session_id').length, 1,
    'repeated schema ensure is idempotent');
  assert.equal(db.prepare("SELECT usage_json FROM usage_observations WHERE observation_id='old'").get().usage_json, '{}');
  const store = createUsageStore(db);
  const legacy = { source: 'fixture', source_record_id: 'legacy-attempt', observation_type: 'attempt', attempt_id: 'legacy-attempt', session_id: 'session-1', occurred_at: '2026-01-01T00:00:00Z', observed_at: '2026-01-01T00:00:00Z', usage: {} };
  assert.equal(store.recordObservations([legacy]).inserted, 1);
  assert.equal(store.recordObservations([legacy]).duplicates, 1);
  assert.equal(db.prepare("SELECT canonical_call_id FROM usage_observations WHERE observation_id='old'").get().canonical_call_id, null);
  assert.equal(db.prepare("SELECT canonical_call_id FROM usage_observations WHERE source_record_id='legacy-attempt'").get().canonical_call_id, null);
  store.recordObservations([{ source: 'fixture', source_record_id: 'attempt-1', observation_type: 'attempt', attempt_id: 'attempt-1', session_id: 'session-1',
    occurred_at: '2026-01-01T00:00:00Z', observed_at: '2026-01-01T00:00:00Z', usage: {}, source_revision: 1,
    billing_dimensions: { route: 'standard' }, currency: 'USD', known_cost_decimal: '1.25', pricing_complete: false,
  }, { source: 'fixture', source_record_id: 'invocation-1', observation_type: 'agent_invocation', invocation_id: 'invocation-1', agent_run_id: 'run-1', session_id: 'session-1',
    occurred_at: '2026-01-01T00:00:00Z', observed_at: '2026-01-01T00:00:00Z', usage: {} }]);
  const rows = store.listObservations({ sessionId: 'session-1', limit: 10 }).observations;
  const attempt = rows.find((row) => row.attempt_id === 'attempt-1');
  const invocation = rows.find((row) => row.invocation_id === 'invocation-1');
  assert.equal(attempt.currency, 'USD'); assert.equal(attempt.known_cost_decimal, '1.25');
  assert.deepEqual(attempt.billing_dimensions, { route: 'standard' }); assert.equal(attempt.pricing_complete, false);
  assert.ok(attempt.canonical_call_id); assert.equal(invocation.usage, null); assert.equal(invocation.canonical_call_id, null);
  db.close();
});
test('reporting schema carries scalar projections, links, and original tariff guard', () => {
  const db = new Database(':memory:'); ensureUsageReportingSchema(db); ensureUsageReportingSchema(db);
  const columns = new Set(db.prepare('PRAGMA table_info(usage_price_evidence)').all().map((row) => row.name));
  for (const column of ['canonical_call_id', 'currency', 'complete', 'known_estimate_decimal', 'evidence_schema_version']) assert.ok(columns.has(column));
  db.prepare("INSERT INTO usage_price_evidence (owner,observation_id,view,tariff_snapshot_id,payload_json,created_at,canonical_call_id) VALUES ('ctm','one','original_estimate','tariff-a','{}','2026-01-01T00:00:00Z','call-a')").run();
  assert.throws(() => db.prepare("INSERT INTO usage_price_evidence (owner,observation_id,view,tariff_snapshot_id,payload_json,created_at,canonical_call_id) VALUES ('ctm','two','original_estimate','tariff-b','{}','2026-01-01T00:00:00Z','call-a')").run(), /original_tariff_conflict/);
  db.prepare("INSERT INTO usage_price_evidence (owner,observation_id,view,tariff_snapshot_id,payload_json,created_at,canonical_call_id) VALUES ('ctm','three','explicit_reprice','tariff-b','{}','2026-01-01T00:00:00Z','call-a')").run();
  db.close();
});
test('atomic writer commits a v3 attempt once and returns exhaustive dispositions', () => {
  const db = new Database(':memory:'); ensureUsageSchema(db); ensureUsageReportingSchema(db);
  const writer = createAtomicUsageWriter(db, { owner: 'ctm' });
  const input = { observations: [{ source: 'atomic', source_record_id: 'one', source_revision: 1, event_kind: 'source_usage', observation_type: 'attempt', attempt_id: 'a-one', session_id: 'atomic-session', occurred_at: '2026-01-01T00:00:00Z', observed_at: '2026-01-01T00:00:00Z', usage: {} }], priceEvidence: [], checkpoints: [] };
  const first = writer.recordPricedUsageObservations(input);
  assert.equal(first.receipt_schema_version, 3); assert.equal(first.inserted, 1); assert.equal(first.dispositions[0].disposition, 'inserted');
  const replay = writer.recordPricedUsageObservations(input);
  assert.equal(replay.duplicates, 1); assert.equal(replay.revision, first.revision);
  db.close();
});
test('telemetry composite identities are encoded into stable accepted source keys', () => {
  const db = atomicDb();
  try {
    const store = createUsageStore(db);
    const [raw] = require('../lib/usage-telemetry').decodeUsageTelemetry({ serviceName: 'claude_code', ctmSessionId: 'session',
      attrs: { 'event.name': 'api_request', 'event.timestamp': '2026-01-01T00:00:00Z', input_tokens: 1, output_tokens: 1, request_id: 'request-1' } });
    assert.match(raw.source_record_id, /^[a-f0-9]+$/);
    assert.equal(raw.response_id, null, 'a request identity is not a response identity');
    assert.equal(raw.provider_request_id, 'request-1');
    assert.equal(store.recordObservations([raw]).inserted, 1);
    assert.equal(store.recordObservations([raw]).duplicates, 1);
    assert.match(createCanonicalCallId('ctm', raw.source, raw.source_record_id), /^[a-f0-9]{64}$/);
  } finally { db.close(); }
});
test('accounting telemetry requires an explicit owner and rejects competing thread mappings', () => {
  const { resolveAccountingOwner } = require('../lib/usage-telemetry');
  const sessions = new Map([['a', { sessionToken: 'provider-a' }], ['b', { sessionToken: 'provider-b' }]]);
  assert.equal(resolveAccountingOwner({ sessions }), null);
  assert.equal(resolveAccountingOwner({ sessions, resourceAttrs: { 'ctm.session_id': 'a' } }), 'a');
  assert.equal(resolveAccountingOwner({ sessions, attrs: { 'conversation.id': 'provider-b' } }), 'b');
  assert.equal(resolveAccountingOwner({ sessions, resourceAttrs: { 'ctm.session_id': 'a' }, attrs: { 'conversation.id': 'provider-b' } }), null);
  sessions.set('c', { sessionToken: 'provider-b' });
  assert.equal(resolveAccountingOwner({ sessions, attrs: { 'conversation.id': 'provider-b' } }), null);
});
test('v3 acknowledgement validates every input identity and rejects aggregate-only or mismatched receipts', () => {
  const { validateCommittedUsageReceipt } = require('@memda/shared/usage-commit-receipt');
  const db = atomicDb();
  try {
    const rows = [atomicAttempt('receipt')];
    const receipt = createAtomicUsageWriter(db).recordPricedUsageObservations({ observations: rows });
    assert.equal(validateCommittedUsageReceipt(receipt, rows).valid, true);
    assert.equal(validateCommittedUsageReceipt({ inserted: 1, duplicates: 0, conflicts: [] }, rows).valid, false);
    assert.equal(validateCommittedUsageReceipt({ ...receipt, dispositions: [] }, rows).valid, false);
    assert.equal(validateCommittedUsageReceipt({ ...receipt, dispositions: [{ ...receipt.dispositions[0], sourceRecordId: 'other' }] }, rows).valid, false);
    assert.equal(validateCommittedUsageReceipt({ ...receipt, inserted: 0 }, rows).valid, false);
  } finally { db.close(); }
});
test('task projection changes invalidate the owner revision while identical rule replay is a no-op', () => {
  const db = atomicDb();
  try {
    const store = createUsageStore(db);
    const rows = [{ prompt_id: 'p1', prompt_seq: 1, rule_task_id: 'p1', rule_source: 'first', rule_version: 1 }, { prompt_id: 'p2', prompt_seq: 2, rule_task_id: 'p2', rule_source: 'own', rule_version: 1 }];
    store.upsertPromptTasks('s', rows);
    const first = store.currentRevision();
    store.upsertPromptTasks('s', rows);
    assert.equal(store.currentRevision(), first);
    store.setPromptTaskByUser('s', { prompt_id: 'p2', action: 'merge_prev', grouping: 'heuristics' });
    assert.equal(store.currentRevision(), first + 1);
    store.writeJudgeDecisions('s', [{ prompt_id: 'p1', judge_task_id: 'p1', judge_label: 'starts_new_task', judge_probability: 1, judge_model: 'fixture' }]);
    assert.equal(store.currentRevision(), first + 2);
  } finally { db.close(); }
});
test('a v3 producer journal keeps conflicts and lost commit proof pending for exact replay', async () => {
  const { createUsageJournal } = require('@memda/shared/usage-journal');
  const producer = new Database(':memory:'); const destination = atomicDb();
  try {
    const journal = createUsageJournal(producer, { owner: 'ctm', receiptSchemaVersion: 3 });
    const rows = [atomicAttempt('outbox')];
    journal.enqueueObservations(rows);
    const missing = await journal.drain(async () => ({ inserted: 1, duplicates: 0, conflicts: [] }));
    assert.equal(missing.delivered, 0); assert.equal(journal.health().pending, 1);
    const writer = createAtomicUsageWriter(destination);
    const lost = await journal.drain(async (bundle) => { writer.recordPricedUsageObservations(bundle); throw new Error('lost acknowledgement'); });
    assert.equal(lost.delivered, 0); assert.equal(journal.health().pending, 1);
    const replay = await journal.drain(async (bundle) => writer.recordPricedUsageObservations(bundle));
    assert.equal(replay.delivered, 1); assert.equal(journal.health().pending, 0);
    assert.equal(destination.prepare('SELECT COUNT(*) n FROM usage_observations').get().n, 1);
    journal.enqueueObservations([atomicAttempt('conflicting-outbox')]);
    await journal.drain(async () => ({ receipt_schema_version: 3, inserted: 0, duplicates: 0, conflicts: [{}], dispositions: [], revision: 1, fenced_skipped: 0 }));
    assert.equal(journal.health().pending, 1);
    assert.equal(journal.health().rejected, 0);
  } finally { producer.close(); destination.close(); }
});
test('a v3 producer journal replays the complete price-evidence bundle to its atomic owner', async () => {
  const { createUsageJournal } = require('@memda/shared/usage-journal');
  const producer = new Database(':memory:'); const destination = atomicDb();
  try {
    const journal = createUsageJournal(producer, { owner: 'ctm', receiptSchemaVersion: 3 });
    const evidence = atomicPriceEvidence('journal-priced');
    const observation = atomicAttempt('journal-priced', 1, {
      provider: 'anthropic', served_model: 'claude-fable-5-1', billing_dimensions: { route: evidence.snapshot.route },
      usage_shape: 'anthropic', usage: { input_tokens: 10, output_tokens: 2 },
    });
    assert.deepEqual(journal.enqueueObservations({ observations: [observation], priceEvidence: [evidence], checkpoints: [] }), { accepted: 1, duplicates: 0 });
    const writer = createAtomicUsageWriter(destination);
    const lost = await journal.drain(async (bundle) => {
      writer.recordPricedUsageObservations(bundle);
      throw new Error('lost acknowledgement');
    });
    assert.equal(lost.delivered, 0);
    assert.equal(journal.health().pending, 1);
    let delivered;
    const result = await journal.drain(async (bundle) => {
      delivered = bundle;
      return writer.recordPricedUsageObservations(bundle);
    });
    assert.deepEqual(delivered.priceEvidence, [evidence]);
    assert.equal(result.delivered, 1);
    assert.equal(destination.prepare('SELECT COUNT(*) AS n FROM usage_price_evidence').get().n, 1);
  } finally { producer.close(); destination.close(); }
});
test('v3 source facts can upgrade an exact legacy observation without inventing original rate evidence', () => {
  const db = atomicDb();
  try {
    const old = { source: 'claude_transcript', source_record_id: 'legacy-upgrade', revision: 1, observation_type: 'attempt', attempt_id: 'legacy-upgrade',
      session_id: 'legacy-upgrade-session', scope: 'inference', provider: 'anthropic', served_model: 'claude-fable-5-1', usage_shape: 'anthropic',
      raw_usage: { input_tokens: 10, output_tokens: 2 }, occurred_at: '2026-01-01T00:00:00Z', observed_at: '2026-01-01T00:00:00Z',
      cost_usd: 0.25, pricing_basis: 'estimate', accounting_metadata: { tariff_snapshot_id: 'a'.repeat(64), member_kind: 'main' } };
    createUsageStore(db).recordObservations([old]);
    const next = { ...old, source_revision: 1, event_kind: 'source_usage', evidence_schema_version: 1, served_model_source: 'response_record',
      agent_role: 'primary', role_source: 'member_kind', observed_at: '2026-01-02T00:00:00Z',
      accounting_metadata: { ...old.accounting_metadata, source_evidence_grade: 'transcript_output_lower_bound', source_finality: 'final' } };
    const writer = createAtomicUsageWriter(db);
    const receipt = writer.recordPricedUsageObservations({ observations: [next] });
    assert.equal(receipt.inserted, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_observations').get().n, 2);
    const read = readCanonicalUsage({ db, filters: { sessionId: old.session_id } });
    assert.equal(read.totals.attempts, 1);
    assert.equal(read.calls[0].served_model_source, 'response_record');
    assert.equal(read.calls[0].agent_role, 'primary');
    assert.equal(read.calls[0].price, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_price_evidence').get().n, 0);
    assert.equal(writer.recordPricedUsageObservations({ observations: [next] }).duplicates, 1);
    const quote = priceAttempt(createCtmTariffResolver({}), { provider: next.provider, served_model: next.served_model,
      usage: normalizeTokenUsage(next.raw_usage, { shape: 'anthropic' }), occurred_at: next.occurred_at });
    const replay = writer.recordPricedUsageObservations({ observations: [next], priceEvidence: [{ source: next.source, sourceRecordId: next.source_record_id, sourceRevision: 1,
      view: 'original_estimate', snapshot: quote.tariff_snapshot, estimate: quote.price_evidence }] });
    assert.equal(replay.duplicates, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_price_evidence').get().n, 0, 'today’s catalog cannot repair a retained hash-only original on replay');
  } finally { db.close(); }
});
test('atomic receipt keeps mixed inserted and duplicate dispositions per input row', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  writer.recordPricedUsageObservations({ observations: [atomicAttempt('mixed')], checkpoints: [], priceEvidence: [] });
  const receipt = writer.recordPricedUsageObservations({ observations: [atomicAttempt('mixed'), atomicAttempt('fresh')], checkpoints: [], priceEvidence: [] });
  assert.deepEqual(receipt.dispositions.map((row) => row.disposition), ['duplicate', 'inserted']);
  assert.equal(receipt.inserted, 1); assert.equal(receipt.duplicates, 1); db.close();
});
test('replay repairs missing full price evidence once and advances owner revision once', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const evidence = atomicPriceEvidence('evidence');
  const row = atomicAttempt('evidence', 1, { provider: 'anthropic', served_model: 'claude-fable-5-1', billing_dimensions: { route: evidence.snapshot.route }, usage_shape: 'anthropic', usage: { input_tokens: 10, output_tokens: 2 } });
  const initial = writer.recordPricedUsageObservations({ observations: [row], checkpoints: [], priceEvidence: [] });
  assert.equal(db.prepare("SELECT currency FROM usage_observations WHERE source_record_id='evidence'").get().currency, null);
  const repaired = writer.recordPricedUsageObservations({ observations: [row], checkpoints: [], priceEvidence: [evidence] });
  assert.equal(repaired.revision, initial.revision + 1); assert.equal(repaired.dispositions[0].evidenceStatus, 'attached');
  assert.equal(db.prepare("SELECT currency FROM usage_observations WHERE source_record_id='evidence'").get().currency, null, 'repair keeps immutable source mirrors untouched');
  const replay = writer.recordPricedUsageObservations({ observations: [row], checkpoints: [], priceEvidence: [evidence] });
  assert.equal(replay.revision, repaired.revision); assert.equal(db.prepare('SELECT count(*) AS n FROM usage_price_evidence').get().n, 1); db.close();
});
test('atomic fence skips an old stored source row with a proof generation', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db); const row = atomicAttempt('fenced', 1, { origin_prompt_id: 'prompt-1', content_generation: 1 });
  writer.recordPricedUsageObservations({ observations: [row], checkpoints: [], priceEvidence: [] });
  db.prepare("INSERT INTO usage_purge_fences(owner,session_id,prompt_id,content_generation,fenced_at) VALUES ('ctm','atomic-session','prompt-1',1,'2026-01-01T00:00:01Z')").run();
  const replay = writer.recordPricedUsageObservations({ observations: [row], checkpoints: [], priceEvidence: [], onFenced: 'skip' });
  assert.equal(replay.dispositions[0].disposition, 'fenced_skipped'); assert.equal(replay.dispositions[0].fenceGeneration, 1); db.close();
});
test('a durable fence skips malformed candidate pricing before evidence validation', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db); const row = atomicAttempt('fenced-malformed', 1, { origin_prompt_id: 'prompt-1', content_generation: 1 });
  writer.recordPricedUsageObservations({ observations: [row], checkpoints: [], priceEvidence: [] });
  db.prepare("INSERT INTO usage_purge_fences(owner,session_id,prompt_id,content_generation,fenced_at) VALUES ('ctm','atomic-session','prompt-1',1,'2026-01-01T00:00:01Z')").run();
  const receipt = writer.recordPricedUsageObservations({ observations: [row], checkpoints: [], priceEvidence: [{ source: 'atomic', sourceRecordId: 'fenced-malformed', sourceRevision: 1, view: 'original_estimate', snapshot: {}, estimate: {} }], onFenced: 'skip' });
  assert.equal(receipt.dispositions[0].disposition, 'fenced_skipped'); assert.equal(db.prepare('SELECT count(*) AS n FROM usage_price_evidence').get().n, 0); db.close();
});
test('source revision after a price envelope gets the next envelope revision', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db); const one = atomicAttempt('sequence');
  const first = writer.recordPricedUsageObservations({ observations: [one], checkpoints: [], priceEvidence: [] });
  const sourceId = first.dispositions[0].observationId;
  const correction = { ...one, event_kind: 'price_correction', usage_source_observation_id: sourceId, price_view: 'explicit_reprice' };
  const second = writer.recordPricedUsageObservations({ observations: [correction], checkpoints: [], priceEvidence: [] });
  const third = writer.recordPricedUsageObservations({ observations: [atomicAttempt('sequence', 2)], checkpoints: [], priceEvidence: [] });
  assert.equal(second.dispositions[0].envelopeRevision, 2); assert.equal(third.dispositions[0].envelopeRevision, 3); db.close();
});
test('conflicting same producer revision rolls back its checkpoint and owner revision', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db); const base = atomicAttempt('conflict');
  writer.recordPricedUsageObservations({ observations: [base], checkpoints: [], priceEvidence: [] });
  const before = db.prepare("SELECT revision FROM usage_owner_revisions WHERE owner='ctm'").get().revision;
  assert.throws(() => writer.recordPricedUsageObservations({ observations: [{ ...base, usage: { input_tokens: 2 } }], checkpoints: [{ source_stream_id: 'stream-1', process_incarnation: 'one', consumed_byte_offset: 4 }], priceEvidence: [] }), { code: 'USAGE_ATOMIC_CONFLICT' });
  assert.equal(db.prepare("SELECT revision FROM usage_owner_revisions WHERE owner='ctm'").get().revision, before); assert.equal(db.prepare("SELECT count(*) AS n FROM usage_source_checkpoints").get().n, 0); db.close();
});
test('stale price CAS writes no correction or revision', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db); const first = writer.recordPricedUsageObservations({ observations: [atomicAttempt('cas')], checkpoints: [], priceEvidence: [] });
  const before = db.prepare("SELECT revision FROM usage_owner_revisions WHERE owner='ctm'").get().revision;
  assert.throws(() => writer.recordPricedUsageObservations({ observations: [{ ...atomicAttempt('cas'), event_kind: 'price_correction', usage_source_observation_id: first.dispositions[0].observationId, expected_usage_source_observation_id: 'stale', price_view: 'explicit_reprice' }], checkpoints: [], priceEvidence: [] }), { code: 'USAGE_ATOMIC_CONFLICT' });
  assert.equal(db.prepare("SELECT count(*) AS n FROM usage_observations WHERE event_kind='price_correction'").get().n, 0); assert.equal(db.prepare("SELECT revision FROM usage_owner_revisions WHERE owner='ctm'").get().revision, before); db.close();
});
test('price correction accepts equal provider-shaped usage after canonical normalization', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const source = atomicAttempt('canonical-reprice', 1, {
    provider: 'anthropic', usage_shape: 'anthropic', usage: { input_tokens: 10, output_tokens: 2 },
  });
  const initial = writer.recordPricedUsageObservations({ observations: [source], checkpoints: [], priceEvidence: [] });
  const correction = {
    ...source, event_kind: 'price_correction', usage_source_observation_id: initial.dispositions[0].observationId,
    expected_usage_source_observation_id: initial.dispositions[0].observationId, price_view: 'explicit_reprice',
  };
  const receipt = writer.recordPricedUsageObservations({ observations: [correction], checkpoints: [], priceEvidence: [] });
  assert.equal(receipt.dispositions[0].disposition, 'inserted');
  db.close();
});
test('price correction rejects a real canonical usage difference', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const source = atomicAttempt('canonical-reprice-difference', 1, {
    provider: 'anthropic', usage_shape: 'anthropic', usage: { input_tokens: 10, output_tokens: 2 },
  });
  const initial = writer.recordPricedUsageObservations({ observations: [source], checkpoints: [], priceEvidence: [] });
  const correction = {
    ...source, usage: { input_tokens: 11, output_tokens: 2 }, event_kind: 'price_correction',
    usage_source_observation_id: initial.dispositions[0].observationId,
    expected_usage_source_observation_id: initial.dispositions[0].observationId, price_view: 'explicit_reprice',
  };
  assert.throws(() => writer.recordPricedUsageObservations({ observations: [correction], checkpoints: [], priceEvidence: [] }), { code: 'USAGE_ATOMIC_CONFLICT' });
  db.close();
});
test('exact request proof materializes one stable canonical call and replays without a revision bump', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const source = (id) => atomicAttempt(`exact-${id}`, 1, {
    source: `exact-source-${id}`, attempt_id: `exact-attempt-${id}`, scope: 'inference', provider: 'anthropic',
    provider_request_id: 'provider-request-1', content_generation: 7,
    billing_dimensions: { provider_api: 'anthropic', billing_provider: 'anthropic', account_scope: 'acct-1', route: 'standard' },
    usage_shape: 'anthropic', usage: { input_tokens: 10, output_tokens: 2 },
  });
  const first = writer.recordPricedUsageObservations({ observations: [source('a'), source('b')], checkpoints: [], priceEvidence: [] });
  const [a, b] = first.dispositions.map((row) => row.observationId);
  const link = { local_observation_id: a, equivalent_observation_id: b, proof_kind: 'provider_request_id' };
  const linked = writer.recordPricedUsageObservations({ observations: [], checkpoints: [], priceEvidence: [], callLinks: [link] });
  const canonical = db.prepare("SELECT * FROM usage_observations WHERE source='usage_canonical'").all();
  assert.equal(canonical.length, 1);
  assert.equal(canonical[0].canonical_call_id, createCanonicalCallId('ctm', 'exact-source-a', 'exact-a'));
  assert.equal(canonical[0].attempt_id, 'exact-attempt-a');
  assert.equal(linked.linksInserted, 1);
  const replay = writer.recordPricedUsageObservations({ observations: [], checkpoints: [], priceEvidence: [], callLinks: [link] });
  assert.equal(replay.revision, linked.revision);
  assert.equal(db.prepare("SELECT count(*) AS n FROM usage_observations WHERE source='usage_canonical'").get().n, 1);
  db.close();
});
test('exact links reject namespace mismatch and do not use similar timestamps as proof', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const source = (id, account, requestId = null) => atomicAttempt(`exact-reject-${id}`, 1, {
    source: `exact-reject-source-${id}`, attempt_id: `exact-reject-attempt-${id}`, scope: 'inference', provider: 'anthropic',
    provider_request_id: requestId, content_generation: 7,
    billing_dimensions: { provider_api: 'anthropic', billing_provider: 'anthropic', account_scope: account, route: 'standard' },
    usage_shape: 'anthropic', usage: { input_tokens: 10, output_tokens: 2 },
  });
  const first = writer.recordPricedUsageObservations({ observations: [source('a', 'acct-a', 'same-request'), source('b', 'acct-b', 'same-request'), source('c', 'acct-a')], checkpoints: [], priceEvidence: [] });
  const [a, b, c] = first.dispositions.map((row) => row.observationId);
  assert.throws(() => writer.recordPricedUsageObservations({ observations: [], checkpoints: [], priceEvidence: [], callLinks: [{ local_observation_id: a, equivalent_observation_id: b, proof_kind: 'provider_request_id' }] }), /namespace mismatch/);
  assert.throws(() => writer.recordPricedUsageObservations({ observations: [], checkpoints: [], priceEvidence: [], callLinks: [{ local_observation_id: a, equivalent_observation_id: c, proof_kind: 'provider_request_id' }] }), /identity proof mismatch/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM usage_call_links').get().n, 0);
  db.close();
});
test('canonical read retains qualified raw alternatives and withholds combined totals for incompatible proof generations', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const source = (id, revision = 1, extra = {}) => atomicAttempt(`fresh-${id}`, revision, {
    source: `fresh-source-${id}`, attempt_id: `fresh-attempt-${id}`, scope: 'inference', provider: 'anthropic', provider_request_id: 'fresh-request',
    content_generation: 1, billing_dimensions: { provider_api: 'anthropic', billing_provider: 'anthropic', account_scope: 'acct', route: 'standard' },
    usage_shape: 'anthropic', usage: { input_tokens: 10, output_tokens: 2 }, ...extra,
  });
  const inserted = writer.recordPricedUsageObservations({ observations: [source('a'), source('b')] });
  const [a, b] = inserted.dispositions.map((row) => row.observationId);
  writer.recordPricedUsageObservations({ callLinks: [{ local_observation_id: a, equivalent_observation_id: b, proof_kind: 'provider_request_id' }] });
  assert.equal(readCanonicalUsage({ db, filters: { sessionId: 'atomic-session' } }).coverage.projection_pending, false);
  db.prepare(`INSERT INTO usage_call_links(owner,link_id,revision,local_observation_id,local_attempt_id,equivalent_owner,equivalent_attempt_id,proof_kind,namespace_digest,proof_digest,session_id,content_generation,status,created_at,equivalent_observation_id,canonical_call_id)
    SELECT owner,link_id,revision+1,local_observation_id,local_attempt_id,equivalent_owner,equivalent_attempt_id,proof_kind,namespace_digest,proof_digest,session_id,content_generation,status,'2026-01-02T00:00:00.000Z',equivalent_observation_id,canonical_call_id FROM usage_call_links`).run();
  const revisedLink = readCanonicalUsage({ db, filters: { sessionId: 'atomic-session' } });
  assert.equal(revisedLink.coverage.projection_pending, true, 'a later link revision invalidates the prior projection');
  assert.equal(revisedLink.totals.attempts, 1);
  writer.recordPricedUsageObservations({ observations: [source('a', 2, { served_model: 'new-model', served_model_source: 'response_record', agent_role: 'primary', role_source: 'member_kind', content_generation: 2, usage: { input_tokens: 10, output_tokens: 3 } })] });
  const stale = readCanonicalUsage({ db, filters: { sessionId: 'atomic-session' } });
  assert.equal(stale.coverage.projection_pending, true);
  assert.equal(stale.totals.attempts, 2, 'incompatible proof generations remain visible as raw alternatives');
  assert.equal(stale.totals.combined_available, false);
  assert.equal(stale.coverage.incompatible_exact_links, 1);
  assert.equal(stale.coverage.qualified_raw_count, 2);
  assert.deepEqual(new Set(stale.calls.map((row) => row.source)), new Set(['fresh-source-a', 'fresh-source-b']));
  db.close();
});
test('exact materialization prefers provider-record usage and rejects known ownership conflicts', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const source = (id, output, grade, role = 'unknown') => atomicAttempt(`authority-${id}`, 1, {
    source: `authority-source-${id}`, attempt_id: `authority-attempt-${id}`, scope: 'inference', provider: 'anthropic', provider_request_id: 'authority-request', content_generation: 1,
    billing_dimensions: { provider_api: 'anthropic', billing_provider: 'anthropic', account_scope: 'acct', route: 'standard' }, usage_shape: 'anthropic', usage: { input_tokens: 10, output_tokens: output }, usage_final: true,
    accounting_metadata: { source_evidence_grade: grade }, agent_role: role, role_source: role === 'unknown' ? 'unknown' : 'member_kind',
  });
  const first = writer.recordPricedUsageObservations({ observations: [source('lower', 2, 'transcript_output_lower_bound'), source('actual', 5, 'provider_record')] });
  const [lower, actual] = first.dispositions.map((row) => row.observationId);
  writer.recordPricedUsageObservations({ callLinks: [{ local_observation_id: lower, equivalent_observation_id: actual, proof_kind: 'provider_request_id' }] });
  const canonical = db.prepare("SELECT usage_json,canonical_field_sources_json FROM usage_observations WHERE source='usage_canonical'").get();
  assert.equal(JSON.parse(canonical.usage_json).output_total, 5);
  assert.equal(JSON.parse(canonical.canonical_field_sources_json).output_total, actual);
  const conflicts = writer.recordPricedUsageObservations({ observations: [source('role-a', 5, 'provider_record', 'primary'), source('role-b', 5, 'provider_record', 'subagent')] });
  assert.throws(() => writer.recordPricedUsageObservations({ callLinks: [{ local_observation_id: conflicts.dispositions[0].observationId, equivalent_observation_id: conflicts.dispositions[1].observationId, proof_kind: 'provider_request_id' }] }), /agent_role/);
  db.close();
});
test('canonical calls keep original and explicit price envelopes distinct and replay the correction once', () => {
  const db = atomicDb();
  try {
    const writer = createAtomicUsageWriter(db);
    const usage = normalizeTokenUsage({ input_total: 10, output_total: 5, cache_read_input: 0, cache_write_input: 0 }, { shape: 'canonical' });
    const snapshot = createTariffSnapshot({ schema_version: 2, provider: 'openai', served_model: 'gpt-test', route: 'default', currency: 'USD',
      captured_at: '2026-01-01T00:00:00Z', validity: { kind: 'observed_catalog', effective_from: null, effective_to: null }, source: 'fixture', source_version: 'v1', applicability: {},
      rates: { ordinary_input: '1', cached_input: '0', cache_write_5m: '0', cache_write_1h: '0', cache_write_unspecified: '0', generated_output: '2' } });
    const row = id => atomicAttempt(`canonical-price-${id}`, 1, { source: `canonical-price-${id}`, attempt_id: `canonical-price-${id}`, provider: 'openai', served_model: 'gpt-test', served_model_source: 'response_record',
      scope: 'inference', content_generation: 1, provider_request_id: 'canonical-price-request', usage_final: true, usage, usage_shape: 'canonical',
      billing_dimensions: { provider_api: 'openai', billing_provider: 'openai', account_scope: 'acct', route: 'default' }, accounting_metadata: { source_evidence_grade: 'provider_record' } });
    const a = row('a'), b = row('b');
    const first = writer.recordPricedUsageObservations({ observations: [a,b], priceEvidence: [{ source: a.source, sourceRecordId: a.source_record_id, sourceRevision: 1,
      view: 'original_estimate', snapshot, estimate: priceCanonicalUsage(usage,snapshot) }] });
    writer.recordPricedUsageObservations({ callLinks: [{ local_observation_id: first.dispositions[0].observationId, equivalent_observation_id: first.dispositions[1].observationId, proof_kind: 'provider_request_id' }] });
    const repriced = createTariffSnapshot({ ...snapshot, rates: { ...snapshot.rates, ordinary_input: '2', generated_output: '4' }, source_version: 'v2' });
    const bundle = { observations: [{ ...a, event_kind: 'price_correction', price_view: 'explicit_reprice', usage_source_observation_id: first.dispositions[0].observationId,
      expected_usage_source_observation_id: first.dispositions[0].observationId }], priceEvidence: [{ source: a.source, sourceRecordId: a.source_record_id, sourceRevision: 1,
      view: 'explicit_reprice', snapshot: repriced, estimate: priceCanonicalUsage(usage,repriced,{view:'explicit_reprice'}) }] };
    writer.recordPricedUsageObservations(bundle);
    const read = view => readCanonicalUsage({ db, filters: { sessionId: 'atomic-session' }, priceView: view });
    assert.equal(read('original_estimate').calls[0].price.amount, '0.00002');
    assert.deepEqual(read('original_estimate').calls[0].price.tariff, {
      schema_version: 2, provider: 'openai', served_model: 'gpt-test', route: 'default', currency: 'USD',
      captured_at: snapshot.captured_at, validity_kind: 'observed_catalog', effective_from: null, effective_to: null, source_version: 'v1',
    });
    assert.equal(read('explicit_reprice').calls[0].price.amount, '0.00004');
    assert.equal(read('explicit_reprice').calls[0].price.tariff.source_version, 'v2');
    assert.equal(read('latest_recorded').calls[0].price.view, 'explicit_reprice');
    const revision = createUsageStore(db).currentRevision();
    assert.equal(writer.recordPricedUsageObservations(bundle).duplicates, 1);
    assert.equal(createUsageStore(db).currentRevision(), revision);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_observations WHERE source='usage_canonical' AND event_kind='price_correction'").get().n, 1);
  } finally { db.close(); }
});
test('a compatible non-representative source revision refreshes its canonical projection', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const source = (id, revision = 1) => atomicAttempt(`refresh-${id}`, revision, {
    source: `refresh-source-${id}`, attempt_id: `refresh-attempt-${id}`, scope: 'inference', provider: 'anthropic', provider_request_id: 'refresh-request', content_generation: 1,
    billing_dimensions: { provider_api: 'anthropic', billing_provider: 'anthropic', account_scope: 'acct', route: 'standard' }, usage_shape: 'anthropic', usage: { input_tokens: 10, output_tokens: 2 },
  });
  const first = writer.recordPricedUsageObservations({ observations: [source('a'), source('b')] });
  writer.recordPricedUsageObservations({ callLinks: [{ local_observation_id: first.dispositions[0].observationId, equivalent_observation_id: first.dispositions[1].observationId, proof_kind: 'provider_request_id' }] });
  const before = db.prepare("SELECT source_revision FROM usage_observations WHERE source='usage_canonical'").get().source_revision;
  writer.recordPricedUsageObservations({ observations: [source('b', 2)] });
  const read = readCanonicalUsage({ db, filters: { sessionId: 'atomic-session' } });
  assert.equal(read.coverage.projection_pending, false);
  assert.equal(read.totals.attempts, 1);
  assert.equal(db.prepare("SELECT MAX(source_revision) revision FROM usage_observations WHERE source='usage_canonical'").get().revision, before + 1);
  db.close();
});
test('canonical reader exposes closed call evidence, typed filters, and non-additive SDK planes', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const source = atomicAttempt('reader-fields', 1, { scope: 'inference', provider: 'anthropic', served_model: 'reader-model', served_model_source: 'response_record', status: 'completed', observed_at: '2026-01-01T00:00:01Z',
    billing_dimensions: { provider_api: 'anthropic', billing_provider: 'anthropic', account_scope: 'acct', route: 'standard', project: 'proj' }, accounting_metadata: { source_evidence_grade: 'provider_record', source_finality: 'final' } });
  writer.recordPricedUsageObservations({ observations: [source] });
  const store = createUsageStore(db);
  store.recordObservations([{ source: 'sdk-plane', source_record_id: 'counter-1', observation_type: 'counter', attempt_id: 'sdk-counter', session_id: 'atomic-session', scope: 'sdk_main_loop', provider: source.provider, served_model: source.served_model,
    billing_dimensions: source.billing_dimensions, occurred_at: '2026-01-01T00:00:00Z', observed_at: '2026-01-01T00:00:00Z', usage: { input_total: 99 }, accounting_metadata: { source_evidence_grade: 'unknown', aggregate: true } }]);
  const read = readCanonicalUsage({ db, filters: { sessionId: 'atomic-session', provider: 'anthropic', servedModel: 'reader-model', route: 'standard', accountScope: 'acct', project: 'proj' } });
  assert.equal(read.totals.attempts, 1);
  assert.equal(read.calls[0].observation_type, 'attempt'); assert.equal(read.calls[0].revision, 1); assert.equal(read.calls[0].observed_at, '2026-01-01T00:00:01.000Z');
  assert.equal(read.calls[0].accounting_metadata.source_evidence_grade, 'provider_record');
  assert.equal(read.auxiliary_planes.non_additive, true); assert.equal(read.auxiliary_planes.scoped_total, 1);
  assert.equal(read.auxiliary_planes.planes[0].observation_type, 'counter');
  assert.equal(read.auxiliary_planes.planes[0].usage.input_total, 99);
  assert.equal(read.coverage.source_evidence_grades.provider_record, 1);
  assert.throws(() => readCanonicalUsage({ db, filters: { sessionId: 'atomic-session', unsupported: 'x' } }), /unsupported filter/);
  db.close();
});
test('SDK planes select current source clocks and prompt scope before their bounded page', () => {
  const db = atomicDb();
  try {
    const writer = createAtomicUsageWriter(db);
    const row = (id, revision, prompt, scope, usage) => atomicAttempt(id, revision, { source: 'sdk-scoped', scope, origin_prompt_id: prompt,
      provider: 'anthropic', served_model: 'Fable', observation_type: scope === 'sdk_tree_snapshot' ? 'counter' : 'attempt', usage_shape: 'canonical', usage,
      accounting_metadata: { aggregate: true, comparable: false, sdk_reported_cost_usd: 0.02, sdk_cost_source: 'sdk_model_usage' } });
    writer.recordPricedUsageObservations({ observations: [row('operation',1,'prompt-a','client_operation',{input_total:1}), row('operation',2,'prompt-a','client_operation',{input_total:2}),
      row('tree',1,'prompt-a','sdk_tree_snapshot',{input_total:300,output_total:10,cache_read_input:20,cache_write_input:125,cache_write_5m_input:50,cache_write_1h_input:75}),
      row('other',1,'prompt-b','sdk_tree_snapshot',{input_total:999})] });
    const read = readCanonicalUsage({ db, filters: { sessionId: 'atomic-session', scope: 'prompt_tree', promptId: 'prompt-a' } });
    assert.equal(read.totals.attempts, 0);
    assert.equal(read.auxiliary_planes.scoped_total, 2);
    assert.equal(read.auxiliary_planes.planes.find(r => r.source_record_id === 'operation').usage.input_total, 2);
    const tree = read.auxiliary_planes.planes.find(r => r.source_record_id === 'tree');
    assert.equal(tree.usage.cache_write_5m_input, 50);
    assert.equal(tree.usage.cache_write_1h_input, 75);
    assert.equal(tree.sdk_reported_estimate, 0.02);
    assert.equal(tree.primary_split, 'unknown');
  } finally { db.close(); }
});
test('a price correction cannot use a stale producer source clock', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const first = writer.recordPricedUsageObservations({ observations: [atomicAttempt('clock', 1)], checkpoints: [], priceEvidence: [] });
  writer.recordPricedUsageObservations({ observations: [atomicAttempt('clock', 2)], checkpoints: [], priceEvidence: [] });
  assert.throws(() => writer.recordPricedUsageObservations({ observations: [{ ...atomicAttempt('clock', 1), event_kind: 'price_correction', usage_source_observation_id: first.dispositions[0].observationId, price_view: 'explicit_reprice' }], checkpoints: [], priceEvidence: [] }), { code: 'USAGE_ATOMIC_CONFLICT' });
  assert.equal(db.prepare("SELECT count(*) AS n FROM usage_observations WHERE event_kind='price_correction'").get().n, 0); db.close();
});
test('source replay reuses committed price mirrors and derived pricing metadata across a fresh catalog generation', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const evidence = atomicPriceEvidence('fresh-catalog');
  const row = atomicAttempt('fresh-catalog', 1, {
    provider: 'anthropic', served_model: 'claude-fable-5-1', billing_dimensions: { route: evidence.snapshot.route }, usage_shape: 'anthropic',
    usage: { input_tokens: 10, output_tokens: 2 }, accounting_metadata: { tariff_source: 'seed', derived_rates: ['cache_write_1h'], priced_components: ['ordinary_input', 'generated_output'] },
  });
  writer.recordPricedUsageObservations({ observations: [row], checkpoints: [], priceEvidence: [evidence] });
  const before = db.prepare("SELECT currency,known_cost_decimal,pricing_complete,cost_usd,pricing_basis,accounting_metadata_json FROM usage_observations WHERE source_record_id='fresh-catalog'").get();
  const changedSnapshot = createTariffSnapshot({ ...evidence.snapshot, rates: { ...evidence.snapshot.rates, ordinary_input: '999' } });
  const changedEstimate = priceCanonicalUsage(normalizeTokenUsage(row.usage, { shape: 'anthropic' }), changedSnapshot, { view: 'original_estimate' });
  const replay = writer.recordPricedUsageObservations({ observations: [{ ...row, observed_at: '2026-01-02T00:00:00Z', accounting_metadata: { tariff_source: 'model_facts', derived_rates: [], priced_components: ['ordinary_input'], unpriced_reason: 'no_tariff_row' } }], checkpoints: [], priceEvidence: [{ ...evidence, snapshot: changedSnapshot, estimate: changedEstimate }] });
  assert.equal(replay.dispositions[0].disposition, 'duplicate');
  const after = db.prepare("SELECT currency,known_cost_decimal,pricing_complete,cost_usd,pricing_basis,accounting_metadata_json FROM usage_observations WHERE source_record_id='fresh-catalog'").get();
  assert.deepEqual(after, before); assert.equal(db.prepare('SELECT count(*) AS n FROM usage_price_evidence').get().n, 1); db.close();
});
test('changed source tokens, model, or ownership at one source revision rolls back its checkpoint', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db);
  const row = atomicAttempt('replay-conflict', 1, { provider: 'anthropic', served_model: 'claude-fable-5-1', usage_shape: 'anthropic', usage: { input_tokens: 10, output_tokens: 2 } });
  writer.recordPricedUsageObservations({ observations: [row], checkpoints: [], priceEvidence: [] });
  const before = db.prepare("SELECT revision FROM usage_owner_revisions WHERE owner='ctm'").get().revision;
  for (const changed of [{ usage: { input_tokens: 11, output_tokens: 2 } }, { served_model: 'claude-opus-5' }, { session_id: 'different-owner' }]) {
    assert.throws(() => writer.recordPricedUsageObservations({ observations: [{ ...row, ...changed }], checkpoints: [{ source_stream_id: `replay-conflict-${Object.keys(changed)[0]}`, process_incarnation: 'one', consumed_byte_offset: 4 }], priceEvidence: [] }), { code: 'USAGE_ATOMIC_CONFLICT' });
  }
  assert.equal(db.prepare("SELECT revision FROM usage_owner_revisions WHERE owner='ctm'").get().revision, before); assert.equal(db.prepare('SELECT count(*) AS n FROM usage_source_checkpoints').get().n, 0); db.close();
});
test('explicit reprice ACK loss reuses its correction and a new tariff appends immutable history', () => {
  const db = atomicDb(); const writer = createAtomicUsageWriter(db); const sourceEvidence = atomicPriceEvidence('reprice');
  const source = atomicAttempt('reprice', 1, { provider: 'anthropic', served_model: 'claude-fable-5-1', billing_dimensions: { route: sourceEvidence.snapshot.route }, usage_shape: 'anthropic', usage: { input_tokens: 10, output_tokens: 2 } });
  const initial = writer.recordPricedUsageObservations({ observations: [source], checkpoints: [], priceEvidence: [] });
  const correctionInput = { event_kind: 'price_correction', source: source.source, source_record_id: source.source_record_id, source_revision: 1, usage_source_observation_id: initial.dispositions[0].observationId, price_view: 'explicit_reprice', expected_usage_source_observation_id: initial.dispositions[0].observationId };
  const repriceSnapshot = createTariffSnapshot({ ...sourceEvidence.snapshot, rates: { ...sourceEvidence.snapshot.rates, generated_output: '99' } });
  const repriceEvidence = { source: source.source, sourceRecordId: source.source_record_id, sourceRevision: 1, view: 'explicit_reprice', snapshot: repriceSnapshot, estimate: priceCanonicalUsage(normalizeTokenUsage(source.usage, { shape: 'anthropic' }), repriceSnapshot, { view: 'explicit_reprice' }) };
  const first = writer.recordPricedUsageObservations({ observations: [correctionInput], checkpoints: [], priceEvidence: [repriceEvidence] });
  const duplicate = writer.recordPricedUsageObservations({ observations: [correctionInput], checkpoints: [], priceEvidence: [repriceEvidence] });
  assert.equal(duplicate.dispositions[0].observationId, first.dispositions[0].observationId); assert.equal(duplicate.dispositions[0].disposition, 'duplicate');
  const newerSnapshot = createTariffSnapshot({ ...repriceSnapshot, rates: { ...repriceSnapshot.rates, generated_output: '199' } });
  const newerEvidence = { ...repriceEvidence, snapshot: newerSnapshot, estimate: priceCanonicalUsage(normalizeTokenUsage(source.usage, { shape: 'anthropic' }), newerSnapshot, { view: 'explicit_reprice' }) };
  const appended = writer.recordPricedUsageObservations({ observations: [correctionInput], checkpoints: [], priceEvidence: [newerEvidence] });
  assert.equal(appended.dispositions[0].disposition, 'inserted'); assert.equal(db.prepare("SELECT count(*) AS n FROM usage_observations WHERE event_kind='price_correction'").get().n, 2);
  assert.equal(db.prepare("SELECT currency FROM usage_observations WHERE source_record_id='reprice' AND event_kind='source_usage'").get().currency, null, 'missing-price repair never updates the old source mirror');
  assert.notEqual(db.prepare('SELECT cost_usd FROM usage_observations WHERE observation_id=?').get(first.dispositions[0].observationId).cost_usd, null, 'new correction mirror comes from committed evidence'); db.close();
});
test('fixtures are synthetic: no host paths, no real prompts, every JSONL line parses', () => {
  const files = fs.readdirSync(FIXTURES).filter((name) => name.endsWith('.jsonl') || name.endsWith('.json'));
  assert.deepEqual(files.sort(), [
    'claude-main.expected.json', 'claude-main.jsonl', 'claude-subagent.expected.json', 'claude-subagent.jsonl', 'claude-subagent.meta.json',
    'codex-child.expected.json', 'codex-child.jsonl', 'codex-legacy-tc.expected.json', 'codex-legacy-tc.jsonl',
    'codex-root-0160.expected.json', 'codex-root-0160.jsonl',
  ]);
  for (const name of files) {
    const text = readText(name);
    assert.doesNotMatch(text, /\/Users\/|\/home\/|example|@[a-z0-9-]+\.(com|net|org)/i, `${name} carries no host path or address`);
    if (name.endsWith('.jsonl')) for (const line of text.split('\n').filter(Boolean)) assert.doesNotThrow(() => JSON.parse(line), `${name} line parses`);
    else assert.doesNotThrow(() => JSON.parse(text));
  }
});
test('a 3-deep Codex child chain maps every level to the root ctm_session_id', () => {
  const db = mappingDb([
    ['root', 'ctm-root', 'codex', 'user', null],
    ['child-1', null, 'codex', 'subagent', 'root'],
    ['child-2', null, 'codex', 'subagent', 'child-1'],
    ['child-3', null, 'codex', 'subagent', 'child-2'],
    ['other-root', 'ctm-other', 'codex', 'user', null],
    ['other-child', null, 'codex', 'subagent', 'other-root'],
    ['claude-child', null, 'claude', 'subagent', 'root'],
  ]);
  try {
    const map = queryProviderChildRootMappings(db);
    assert.deepEqual(map.get('child-1'), { root_agent_session_id: 'root', ctm_session_id: 'ctm-root', depth: 1, path: ['child-1', 'root'] });
    assert.deepEqual(map.get('child-2'), { root_agent_session_id: 'root', ctm_session_id: 'ctm-root', depth: 2, path: ['child-2', 'child-1', 'root'] });
    assert.deepEqual(map.get('child-3'), { root_agent_session_id: 'root', ctm_session_id: 'ctm-root', depth: 3, path: ['child-3', 'child-2', 'child-1', 'root'] });
    assert.equal(map.get('other-child').ctm_session_id, 'ctm-other');
    assert.equal(map.has('root'), false, 'a root without a parent is not a child');
    assert.equal(map.has('claude-child'), false, 'only the requested provider is walked');
    assert.deepEqual([...map.keys()].sort(), ['child-1', 'child-2', 'child-3', 'other-child']);
    assert.deepEqual(map.diagnostics, { cycles: [], max_depth_exceeded: [], unresolved: [] });
    // The claude provider can be asked for explicitly.
    assert.deepEqual([...queryProviderChildRootMappings(db, { provider: 'claude' }).keys()], ['claude-child']);
  } finally { db.close(); }
});
test('the owner may be an agent id that is itself a ctm_sessions row, and the nearest owner wins', () => {
  const db = mappingDb([
    ['tab-agent', null, 'codex', 'user', null],
    ['mid', 'ctm-mid', 'codex', 'user', 'tab-agent'],
    ['leaf', null, 'codex', 'subagent', 'mid'],
    ['leaf-2', null, 'codex', 'subagent', 'tab-agent'],
  ], { ctmSessions: ['tab-agent'] });
  try {
    const map = queryProviderChildRootMappings(db);
    assert.equal(map.get('leaf-2').ctm_session_id, 'tab-agent');
    assert.equal(map.get('leaf').ctm_session_id, 'ctm-mid', 'the walk stops at the nearest ancestor a CTM session owns');
    assert.deepEqual(map.get('leaf').path, ['leaf', 'mid']);
  } finally { db.close(); }
});
test('a cycle terminates at maxDepth with a diagnostic and is never mapped', () => {
  const db = mappingDb([
    ['root', 'ctm-root', 'codex', 'user', null],
    ['ok', null, 'codex', 'subagent', 'root'],
    ['loop-a', null, 'codex', 'subagent', 'loop-b'],
    ['loop-b', null, 'codex', 'subagent', 'loop-a'],
    ['self', null, 'codex', 'subagent', 'self'],
  ]);
  try {
    const map = queryProviderChildRootMappings(db, { maxDepth: 8 });
    assert.deepEqual([...map.keys()], ['ok']);
    assert.deepEqual(map.diagnostics.cycles.map((c) => c.agent_session_id).sort(), ['loop-a', 'loop-b', 'self']);
    assert.deepEqual(map.diagnostics.cycles.find((c) => c.agent_session_id === 'loop-a').path, ['loop-a', 'loop-b', 'loop-a']);
    assert.deepEqual(map.diagnostics.max_depth_exceeded, []);
  } finally { db.close(); }
});
test('a chain deeper than maxDepth is reported, an orphan chain is unresolved, and unusable schemas yield an empty map', () => {
  const db = mappingDb([
    ['root', 'ctm-root', 'codex', 'user', null],
    ['d1', null, 'codex', 'subagent', 'root'],
    ['d2', null, 'codex', 'subagent', 'd1'],
    ['d3', null, 'codex', 'subagent', 'd2'],
    ['orphan', null, 'codex', 'subagent', 'ghost'],
  ]);
  try {
    const map = queryProviderChildRootMappings(db, { maxDepth: 2 });
    assert.deepEqual([...map.keys()].sort(), ['d1', 'd2']);
    assert.deepEqual(map.diagnostics.max_depth_exceeded, ['d3']);
    assert.deepEqual(map.diagnostics.unresolved, ['orphan']);
    assert.equal(queryProviderChildRootMappings(db, { maxDepth: 3 }).get('d3').depth, 3);
  } finally { db.close(); }
  const bare = new Database(':memory:');
  try {
    assert.equal(queryProviderChildRootMappings(bare).size, 0);
    bare.exec('CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY)');
    assert.equal(queryProviderChildRootMappings(bare).size, 0);
  } finally { bare.close(); }
});
