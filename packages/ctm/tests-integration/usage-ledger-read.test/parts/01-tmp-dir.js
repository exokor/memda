'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const EXPECTED_MODIFIED = '2026-01-02T03:04:05Z';



function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  S.TMP_DIRS.push(dir);
  return dir;
}

// A minimal core db with only the columns the read model resolves scope and source coverage from.
// `sourceColumns` is the exact set of optional columns to create: `true` (all of them, the current
// install), `false` (none: a pre-source-column install), or an explicit ARRAY for a PARTIAL install
// -- the case that proves a missing optional metric cannot erase a known transcript path.
// `workerLaunch` adds the worker row's LAUNCH columns -- `created_at` and `launch_json` --
// which a core db predating them does not have; a fixture that wants launch facts must ask for them.
function buildCoreDb({ agentSessions = [], ctmSessions = [], workerSessions = [], sourceColumns = true, workerRuntime = false, workerLaunch = false } = {}) {
  const db = new Database(path.join(tmpDir('usage-ledger-read-core-'), 'task-manager.db'));
  S.CORE_DBS.push(db);
  const present = sourceColumns === true
    ? [...S.CORE_SOURCE_COLUMNS, ...S.CORE_TOKEN_COLUMNS]
    : sourceColumns === false ? [] : sourceColumns;
  const optional = present.length > 0
    ? `, ${present.map((name) => S.CORE_OPTIONAL_COLUMN_DDL[name]).join(', ')}`
    : '';
  // The whole fixture is ONE transaction. Every statement outside one is its own autocommit
  // transaction, and on a busy host each of those costs a rollback-journal fsync, so building a large
  // fixture statement-by-statement is dominated by fsyncs. The rows written, and therefore every
  // assertion that reads them, are identical.
  // `canonicalCore` below seeds its own rows the same way for the same reason.
  db.transaction(() => {
    db.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE agent_sessions (
        agent_session_id TEXT NOT NULL,
        provider TEXT,
        ctm_session_id TEXT,
        parent_agent_session_id TEXT${optional}
      );
      CREATE TABLE worker_sessions (
        ctm_session_id TEXT,
        parent_ctm_session_id TEXT,
        hidden_at TEXT,
        model TEXT DEFAULT '',
        route_alias TEXT DEFAULT '',
        terminal_at TEXT DEFAULT ''
        ${workerRuntime ? ", generation INTEGER NOT NULL DEFAULT 1, runtime_json TEXT NOT NULL DEFAULT ''" : ''}
        ${workerLaunch ? ', created_at TEXT, launch_json TEXT' : ''}
      );
    `);
    const insCtm = db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)');
    for (const id of ctmSessions) insCtm.run(id);
    const agentCols = ['agent_session_id', 'provider', 'ctm_session_id', 'parent_agent_session_id', ...present];
    const insAgent = db.prepare(`INSERT INTO agent_sessions (${agentCols.join(', ')})`
      + ` VALUES (${agentCols.map(() => '?').join(', ')})`);
    for (const row of agentSessions) {
      insAgent.run(...[
        row.session_id, row.provider, row.ctm_session_id ?? null, row.parent ?? null,
        ...present.map((name) => (row[name] === undefined ? S.CORE_OPTIONAL_DEFAULTS[name] : row[name])),
      ]);
    }
    const insWorker = db.prepare(`INSERT INTO worker_sessions
      (ctm_session_id, parent_ctm_session_id, hidden_at, model, route_alias, terminal_at${workerRuntime ? ', generation, runtime_json' : ''}${workerLaunch ? ', created_at, launch_json' : ''})
      VALUES (?, ?, ?, ?, ?, ?${workerRuntime ? ', ?, ?' : ''}${workerLaunch ? ', ?, ?' : ''})`);
    for (const row of workerSessions) {
      insWorker.run(row.ctm_session_id, row.parent_ctm_session_id, row.hidden_at ?? null,
        row.model ?? '', row.route_alias ?? '', row.terminal_at ?? '',
        ...(workerRuntime ? [row.generation ?? 1, row.runtime_json ?? ''] : []),
        ...(workerLaunch ? [row.created_at ?? null, row.launch_json ?? null] : []));
    }
  })();
  return db;
}

function openLedger(prefix) {
  const store = S.openUsageLedger(path.join(tmpDir(prefix), 'usage.db'));
  S.STORES.push(store);
  return store;
}

// A usage_calls row with every NOT NULL column satisfied; `over` overrides any field.
function call(over = {}) {
  return {
    call_key: 'claude:msg:req', provider: 'claude', session_id: 's', agent_id: '', prompt_id: null,
    ts: 1000, model: 'claude-opus-4-6', input: 10, output: 5, cache_read: 0,
    cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, output_final: 0, basis: 'record', line_offset: 0,
    ...over,
  };
}

// A pre-v3 ledger: the v3 identity/prompt-provenance columns and the alias/meta tables are
// removed from a REAL schema -- exactly the file an older writer left behind. Facts are seeded with
// the CURRENT writer and the file is devolved afterwards, because the v3 writer cannot (and must
// not) write a pre-v3 schema: the point under test is the READER's degradation, not a legacy write.
function devolveLedgerToV2(store) {
  store.db.exec(`
    ALTER TABLE usage_calls DROP COLUMN request_id;
    ALTER TABLE usage_calls DROP COLUMN identity_conflict;
    ALTER TABLE usage_prompts DROP COLUMN source_event_digest;
    ALTER TABLE usage_prompts DROP COLUMN content_fingerprint;
    ALTER TABLE usage_prompts DROP COLUMN native_turn_id;
    ALTER TABLE usage_prompts DROP COLUMN provider_message_digest;
    ALTER TABLE usage_prompts DROP COLUMN kind;
    ALTER TABLE usage_prompts DROP COLUMN text;
    ALTER TABLE usage_prompts DROP COLUMN text_truncated;
    DROP TABLE usage_prompt_aliases;
    DROP TABLE usage_ledger_meta;
  `);
  return store;
}

// Read <dir>/usage.db through a READONLY handle, the way the read pool opens it.
function openReadonlyLedger(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  S.CORE_DBS.push(db);
  return db;
}

// A ledger whose facts were seeded by the real writer, then closed and reopened read-only.
function seededLedger(prefix, seed) {
  const dir = tmpDir(prefix);
  const dbPath = path.join(dir, 'usage.db');
  const store = S.openUsageLedger(dbPath);
  S.STORES.push(store);
  seed(store);
  return { dbPath, store };
}

// ---------------------------------------------------------------------------
// readLedgerSession: coverage + totals + rollup + prompts + agents + reported.
// ---------------------------------------------------------------------------

function buildScopedLedger() {
  const store = openLedger('usage-ledger-read-scoped-');

  // The Claude root: two prompts, one subagent spawned by prompt 2.
  store.upsertBatch({
    file: S.file({ source_path: '/r/claude-root-1.jsonl', session_id: 'claude-root-1' }),
    checkpoint: {
      read_offset: 200, size_seen: 200, skipped_lines_delta: 1, status: 'current',
      parser_version: S.PARSER_CURRENT, mtime_ms: S.OBSERVED_MTIME_MS,
    },
    prompts: [
      { session_id: 'claude-root-1', prompt_id: 'p1', ts: 100, preview: 'first question' },
      { session_id: 'claude-root-1', prompt_id: 'p2', ts: 200, preview: 'second question' },
    ],
    calls: [
      call({ call_key: 'claude:c1:r1', session_id: 'claude-root-1', prompt_id: 'p1', ts: 110, input: 10, output: 5, price_version: 'v1', cost_micros: 100 }),
      call({ call_key: 'claude:c2:r2', session_id: 'claude-root-1', prompt_id: 'p1', ts: 120, input: 20, output: 8, price_version: 'v1', cost_micros: 200 }),
      call({ call_key: 'claude:c3:r3', session_id: 'claude-root-1', prompt_id: 'p2', ts: 210, input: 30, output: 9, price_version: 'v1', cost_micros: 300 }),
      // Subagent calls: one names prompt 2 explicitly, one does not -- the rollup's
      // spawn join (usage_agents.parent_tool_use_id -> usage_spawns.prompt_id) must
      // attribute BOTH to prompt 2.
      call({ call_key: 'claude:c4:r4', session_id: 'claude-root-1', agent_id: 'agent-x', prompt_id: 'p2', ts: 220, input: 40, output: 11, price_version: 'v1', cost_micros: 400 }),
      call({ call_key: 'claude:c5:r5', session_id: 'claude-root-1', agent_id: 'agent-x', prompt_id: null, ts: 230, input: 50, output: 12, price_version: 'v1', cost_micros: 500 }),
    ],
    agents: [{ session_id: 'claude-root-1', agent_id: 'agent-x', parent_tool_use_id: 'tool-42', agent_type: 'general-purpose', description: 'spawned helper' }],
    spawns: [{ session_id: 'claude-root-1', tool_use_id: 'tool-42', prompt_id: 'p2' }],
    reported: {
      session_id: 'claude-root-1', total_cost_usd: 1.25, observed_line_offset: 5,
      model_usage_json: JSON.stringify({ 'claude-opus-4-6': { inputTokens: 150, outputTokens: 45 } }),
    },
  });

  // The Codex root: an error file (coverage must count it), one call.
  store.upsertBatch({
    file: S.file({ source_path: '/r/codex-root-1.jsonl', provider: 'codex', session_id: 'codex-root-1' }),
    checkpoint: {
      read_offset: 10, size_seen: 50, skipped_lines_delta: 0, status: 'error',
      parser_version: S.PARSER_CURRENT, mtime_ms: S.OBSERVED_MTIME_MS, error: 'torn line',
    },
    calls: [call({ call_key: 'codex:d1:e1', provider: 'codex', session_id: 'codex-root-1', model: 'gpt-5-codex', ts: 300, input: 7, output: 3, price_version: 'v1', cost_micros: 70 })],
  });

  // The delegated worker's own Claude root.
  store.upsertBatch({
    file: S.file({ source_path: '/r/claude-worker.jsonl', session_id: 'claude-worker' }),
    checkpoint: { read_offset: 5, size_seen: 5, skipped_lines_delta: 0, status: 'current', parser_version: S.PARSER_CURRENT, mtime_ms: S.OBSERVED_MTIME_MS },
    calls: [call({ call_key: 'claude:w1:r1', session_id: 'claude-worker', ts: 400, input: 1, output: 1, price_version: 'v1', cost_micros: 10 })],
  });

  // The native subagent's own transcript: a source that is not an accounting root.
  store.upsertBatch({
    file: S.file({ source_path: '/r/native-1.jsonl', session_id: 'claude-root-1', agent_id: 'agent-x' }),
    checkpoint: { read_offset: 30, size_seen: 30, skipped_lines_delta: 0, status: 'current', parser_version: S.PARSER_CURRENT, mtime_ms: S.OBSERVED_MTIME_MS },
  });

  return store;
}

function scopedCoreDb() {
  return buildCoreDb({
    ctmSessions: ['ctm-root', 'ctm-worker', 'ctm-orphan'],
    agentSessions: [
      { session_id: 'claude-root-1', provider: 'claude', ctm_session_id: 'ctm-root', jsonl_path: '/r/claude-root-1.jsonl', file_size: 200, modified_at: EXPECTED_MODIFIED },
      { session_id: 'codex-root-1', provider: 'codex', ctm_session_id: 'ctm-root', jsonl_path: '/r/codex-root-1.jsonl', file_size: 50, modified_at: EXPECTED_MODIFIED },
      // A native transcript: expected coverage even though it is not an accounting root.
      { session_id: 'claude-native-1', provider: 'claude', ctm_session_id: 'ctm-root', parent: 'claude-root-1', jsonl_path: '/r/native-1.jsonl', file_size: 30, modified_at: EXPECTED_MODIFIED },
      { session_id: 'claude-worker', provider: 'claude', ctm_session_id: 'ctm-worker', jsonl_path: '/r/claude-worker.jsonl', file_size: 5, modified_at: EXPECTED_MODIFIED },
      // Expected but never ingested.
      { session_id: 'claude-never', provider: 'claude', ctm_session_id: 'ctm-root', jsonl_path: '/r/never.jsonl', file_size: 9, modified_at: EXPECTED_MODIFIED },
      // Ingested by an OLDER parser reading: stale until the re-read lands.
      { session_id: 'claude-stale', provider: 'claude', ctm_session_id: 'ctm-worker', jsonl_path: '/r/stale.jsonl', file_size: 12, modified_at: EXPECTED_MODIFIED },
    ],
    workerSessions: [
      { ctm_session_id: 'ctm-worker', parent_ctm_session_id: 'ctm-root' },
      { ctm_session_id: 'ctm-orphan', parent_ctm_session_id: 'ctm-root' },
    ],
  });
}

// ---------------------------------------------------------------------------
// readLedgerCalls: keyset paging without duplicates or gaps.
// ---------------------------------------------------------------------------

function buildPagingLedger() {
  const store = openLedger('usage-ledger-read-paging-');
  const paged = [];
  for (let i = 0; i < 250; i += 1) {
    paged.push(call({
      call_key: `k${String(i).padStart(4, '0')}`,
      session_id: 'pg',
      ts: 100000 - i, // strictly descending: newest first is i ascending
      input: i,
    }));
  }
  store.upsertBatch({ file: S.file({ source_path: '/r/pg.jsonl', session_id: 'pg' }), calls: paged });

  const clamped = [];
  for (let i = 0; i < 600; i += 1) {
    clamped.push(call({ call_key: `c${String(i).padStart(4, '0')}`, session_id: 'clamp', ts: 500000 - i }));
  }
  store.upsertBatch({ file: S.file({ source_path: '/r/clamp.jsonl', session_id: 'clamp' }), calls: clamped });
  return store;
}
// `core` is passed through to `buildCoreDb` for the fixtures that need MORE than the canonical
// tables -- the fallback proof reads the worker record (`worker_sessions`) and the turn index out
// of the SAME core db, so `resolveScope` and the projection are asserted against one fixture.
function canonicalCore(rows = [], core = {}) {
  const db = buildCoreDb(core);
  // Seed one atomic fixture: the schema AND the rows share a single transaction, because every
  // statement outside one is its own autocommit transaction -- here three CREATE TABLEs plus, for
  // the 2,000-turn cases, every row. The tables created and the rows written are unchanged.
  db.transaction(() => {
    db.exec(`CREATE TABLE conversation_turn_index_v2(session_id TEXT,turn_id TEXT,kind TEXT,first_position_key TEXT,prompt_stable_key TEXT,started_at_ms INTEGER,updated_at_ms INTEGER);
      CREATE TABLE conversation_text_items_v2(session_id TEXT,stable_key TEXT,turn_id TEXT,kind TEXT,provenance TEXT,text TEXT,content_hash TEXT,provider_message_digest TEXT,source_event_digest TEXT);
      CREATE TABLE conversation_item_placement_v2(session_id TEXT,stable_key TEXT,visible INTEGER);`);
    const turn = db.prepare('INSERT INTO conversation_turn_index_v2 VALUES (?,?,?,?,?,?,?)');
    const item = db.prepare('INSERT INTO conversation_text_items_v2 VALUES (?,?,?,?,?,?,?,?,?)');
    const placement = db.prepare('INSERT INTO conversation_item_placement_v2 VALUES (?,?,?)');
    for (const [i, row] of rows.entries()) {
      const session = row.session || 'ctm'; const key = `key-${i}`;
      turn.run(session, row.id, row.kind || 'human', String(i).padStart(5, '0'), row.noPrompt ? null : key, row.ts ?? i, 1);
      item.run(session, key, row.id, row.itemKind || 'user_prompt', row.provenance || 'human', row.text || 'task', row.content_hash || `hash-${i}`, row.digest || '', row.event || '');
      placement.run(session, key, row.visible === false ? 0 : 1);
    }
  })();
  return db;
}

// The scope a delegated fixture needs: the lead's own provider session, one provider session per
// worker (role `delegated`, mapped to its CTM id) and the generation window that worker recorded.
// `extra` adds provider sessions the fixtures name but that carry no worker identity.
function delegatedScope(workers, extra = []) {
  return {
    provider_sessions: [
      { session_id: 'claude', role: 'self' },
      ...extra,
      ...workers.map((w) => ({ session_id: w.session_id, role: 'delegated', ctm_session_id: w.ctm_session_id })),
    ],
    workers: workers.map((w) => ({
      ctm_session_id: w.ctm_session_id, generation: w.generation, generation_ends_ms: w.generation_ends_ms,
    })),
  };
}

// Launch edges, written the way the delegation writer stores them: a lead transcript file (`agent_id` is the FILE's agent)
// plus one row per accepted delegate/resume call.
function insertEdges(store, edges, { fileId = 1, agentId = '' } = {}) {
  store.db.prepare(`INSERT INTO usage_files(file_id,source_path,provider,session_id,agent_id,parser_version,updated_at)
    VALUES (?,?,?,?,?,6,1)`).run(fileId, `/r/lead-${fileId}`, 'codex', 'claude', agentId);
  const insert = store.db.prepare(`INSERT INTO usage_delegations
    (session_id,call_id,prompt_id,worker_ctm_session_id,generation,tool,ts,source_file_id,line_offset) VALUES (?,?,?,?,?,?,?,?,?)`);
  for (const [index, edge] of edges.entries()) {
    insert.run(edge.session_id ?? 'claude', edge.call_id ?? `call-${fileId}-${index}`, edge.prompt_id ?? null,
      edge.worker_ctm_session_id, edge.generation, edge.tool ?? 'delegate', edge.ts ?? 0, fileId, index);
  }
}

// Attribution only RELABELS. Every call and micro-dollar the rollup carries is on
// exactly one rendered row or one explicit unlinked bucket, the session's own total is untouched and
// the rollup the projection read is never rewritten.
function assertConserved(result, ledger, rollupBefore) {
  const sum = (rows, key) => rows.reduce((n, row) => n + (Number(row.totals[key]) || 0), 0);
  for (const key of ['calls', 'cost_micros']) {
    const expected = ledger.rollup.reduce((n, row) => n + (Number(row[key]) || 0), 0);
    assert.equal(sum(result.task_projection.tasks, key) + sum(result.task_projection.unlinked, key), expected,
      `${key} must stay conserved across rendered rows and unlinked buckets`);
  }
  assert.equal(result.task_projection.attribution.metrics.calls.session, ledger.totals.calls, 'the session total is unchanged');
  assert.equal(JSON.stringify(ledger.rollup), rollupBefore, 'attribution never rewrites the rollup it read');
}

function sessionTotalsOf(rollup) {
  const totals = {};
  for (const key of ['calls', 'input', 'output', 'output_lower_bound', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'reasoning', 'cost_micros', 'unpriced_calls']) {
    totals[key] = rollup.reduce((n, row) => n + (Number(row[key]) || 0), 0);
  }
  return totals;
}
function sharedNativeTurnFixture(prefix, { rollup, prompts = S.SHARED_NATIVE_PROMPTS, aliasesTruncated = false } = {}) {
  const core = canonicalCore([
    { id: 'H1', event: 'event-one', ts: 1000 },
    { id: 'H2', event: 'event-two', ts: 2000 },
  ]);
  const store = openLedger(prefix);
  store.db.exec("INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES('codex','child',NULL)");
  const ledger = { revision: 1, aliases_truncated: aliasesTruncated, prompts, rollup };
  const scope = { provider_sessions: [{ session_id: 'codex', provider: 'codex', role: 'self' }] };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  const callsFor = (canonicalTurnId) => result.task_projection.turns.find((t) => t.canonical_turn_id === canonicalTurnId).totals.calls;
  const costFor = (canonicalTurnId) => result.task_projection.turns.find((t) => t.canonical_turn_id === canonicalTurnId).totals.cost_micros;
  const reasonTotals = (reason) => result.task_projection.unlinked.find((u) => u.reason === reason)?.totals || null;
  // Conservation: every rollup call is counted exactly once, attributed or not.
  const conserved = () => result.task_projection.turns.reduce((n, t) => n + t.totals.calls, 0)
    + result.task_projection.unlinked.reduce((n, u) => n + u.totals.calls, 0);
  return { result, callsFor, costFor, reasonTotals, conserved };
}

// The native-child shape, end to end through parser, store and
// projection. The child file declares the parent as its session, copies the parent's history, and
// writes its own calls with `root_turn_id` = the PARENT's human turn.
function codexChildResponseItem(text, turnId, ts) {
  return { type: 'response_item', timestamp: ts, payload: { type: 'message', id: `msg_synthetic_${turnId}_${ts}`, role: 'user',
    content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: { turn_id: turnId, create_time: ts, content_item_kinds: ['input_text'] } } };
}
function deferredTaskTest() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }

// ---------------------------------------------------------------------------
// Truthful attribution accounting
//
// `attribution` reconciles the FULL session totals (never a row-count cap) against the rows Tasks
// and Prompts render plus the explicit unlinked buckets. Every fixture below carries EVERY bucket so
// a conservation assertion is a real statement about the facts, not about a field a fixture forgot.
// ---------------------------------------------------------------------------
function rollupRow(over = {}) {
  return { session_id: 'claude', prompt_id: '', agent_id: '', model: 'claude-opus-4-6', calls: 0, input: 0, output: 0,
    output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 0, unpriced_calls: 0, ...over };
}

// A lead transcript file carrying only ATTEMPTS: exactly what a transport deadline leaves behind.
function insertAttempts(store, attempts, { fileId = 1, agentId = '' } = {}) {
  store.db.prepare(`INSERT INTO usage_files(file_id,source_path,provider,session_id,agent_id,parser_version,updated_at)
    VALUES (?,?,?,?,?,7,1)`).run(fileId, `/r/lead-${fileId}`, 'codex', 'claude', agentId);
  const insert = store.db.prepare(`INSERT INTO usage_delegation_attempts
    (session_id,call_id,prompt_id,tool,arg_key,ts,source_file_id,line_offset) VALUES (?,?,?,?,?,?,?,?)`);
  for (const [index, attempt] of attempts.entries()) {
    insert.run(attempt.session_id ?? 'claude', attempt.call_id, attempt.prompt_id ?? null,
      attempt.tool ?? 'delegate', attempt.arg_key ?? null, attempt.ts ?? 0, fileId, index);
  }
}

// The scope shape `resolveScope` produces, with the launches written by hand so the resolution rules
// are asserted against exact instants instead of against another layer's arithmetic.
function launchScope(workers) {
  return {
    provider_sessions: [
      { session_id: 'claude', role: 'self' },
      ...workers.map((w) => ({ session_id: w.session_id, role: 'delegated', ctm_session_id: w.ctm_session_id })),
    ],
    workers: workers.map((w) => ({
      ctm_session_id: w.ctm_session_id, generation: w.generation,
      generation_ends_ms: w.generation_ends_ms ?? [], launches: w.launches,
    })),
  };
}

// One worker on generation 1, one attempt set, one rollup row: the smallest fixture that can show
// whether an attempt resolved a launch the transcript never recorded.
function attemptProjection({ attempts, launch = {}, prompts = [S.DELEGATION_PROMPT_A] } = {}) {
  const store = openLedger('usage-ledger-attempt-');
  insertAttempts(store, attempts);
  const core = canonicalCore([{ id: 'A', text: 'launch worker', digest: 'uuid-a' }]);
  const scope = launchScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 1,
    launches: [{ generation: 1, at_ms: S.LAUNCH_AT_MS, caller_tool_use_id: null, arg_key: '/r/brief.md', ...launch }] }]);
  const rollup = [rollupRow({ session_id: 'wsess', prompt_id: 'w-gen1', model: 'deepseek', calls: 5, input: 50, cost_micros: 50, first_ts: 500, last_ts: 500 })];
  const ledger = { revision: 1, totals: sessionTotalsOf(rollup), prompts, rollup };
  return { result: S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger), ledger, rollupBefore: JSON.stringify(rollup) };
}

// ---------------------------------------------------------------------------
// The LAUNCH-TIME fallback. The vendor REWROTE the lead transcript, so
// neither the accepted edge nor the launch attempt survives and the worker's calls fell
// into `delegation_edge_missing` -- even though CTM's OWN records say WHEN the worker was launched
// (`worker_sessions.created_at`, the continuation receipts) and WHICH lead turns exist
// (`conversation_turn_index_v2`). The fallback charges the generation to the lead turn ACTIVE at the
// launch instant, and only when no OTHER canonical turn could have held the launch call.
//
// It never touches a key the edges or an attempt filled, and it never runs for a NESTED worker (whose launch
// was made by another worker, not by a lead turn) nor on a canonical window that is unavailable or
// capped -- a partial turn index cannot prove which turn was active.
// ---------------------------------------------------------------------------

// The scope shape `resolveScope` publishes, with the launches written by hand so the resolution is
// asserted against exact instants instead of another layer's arithmetic. `parent_ctm_session_id`
// defaults to the scope ROOT (`ctm`), because every fixture here except the nested one WANTS the
// fallback: the parent check is what makes a nested worker fallback-proof, so a fixture must opt INTO
// the nested shape deliberately.
function launchFallbackScope(workers) {
  return {
    provider_sessions: [
      { session_id: 'claude', role: 'self' },
      ...workers.map((w) => ({ session_id: w.session_id, role: 'delegated', ctm_session_id: w.ctm_session_id })),
    ],
    workers: workers.map((w) => ({
      ctm_session_id: w.ctm_session_id,
      parent_ctm_session_id: w.parent_ctm_session_id ?? 'ctm',
      generation: w.generation,
      generation_ends_ms: w.generation_ends_ms ?? [],
      launches: w.launches,
    })),
  };
}

// One direct-child worker on generation 1 whose launch the lead transcript never recorded, plus the
// canonical lead turns the fallback has to choose between.
function fallbackGen1Fixture({ turns, launch = {}, parent_ctm_session_id }) {
  const store = openLedger('usage-ledger-launch-fallback-');
  const core = canonicalCore(turns);
  const scope = launchFallbackScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 1,
    generation_ends_ms: [], parent_ctm_session_id,
    launches: [{ generation: 1, at_ms: S.LAUNCH_AT_MS, caller_tool_use_id: null, arg_key: null, ...launch }] }]);
  const rollup = [rollupRow({ session_id: 'wsess', prompt_id: 'w-gen1', model: 'deepseek',
    calls: 5, input: 50, cost_micros: 50, first_ts: S.LAUNCH_AT_MS + 1000, last_ts: S.LAUNCH_AT_MS + 1000 })];
  const ledger = { revision: 1, totals: sessionTotalsOf(rollup), prompts: [], rollup };
  return { result: S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger), ledger, rollupBefore: JSON.stringify(rollup) };
}
exports.tmpDir = tmpDir;
exports.buildCoreDb = buildCoreDb;
exports.openLedger = openLedger;
exports.call = call;
exports.devolveLedgerToV2 = devolveLedgerToV2;
exports.openReadonlyLedger = openReadonlyLedger;
exports.seededLedger = seededLedger;
exports.buildScopedLedger = buildScopedLedger;
exports.scopedCoreDb = scopedCoreDb;
exports.buildPagingLedger = buildPagingLedger;
exports.canonicalCore = canonicalCore;
exports.delegatedScope = delegatedScope;
exports.insertEdges = insertEdges;
exports.assertConserved = assertConserved;
exports.sessionTotalsOf = sessionTotalsOf;
exports.sharedNativeTurnFixture = sharedNativeTurnFixture;
exports.codexChildResponseItem = codexChildResponseItem;
exports.deferredTaskTest = deferredTaskTest;
exports.rollupRow = rollupRow;
exports.insertAttempts = insertAttempts;
exports.launchScope = launchScope;
exports.attemptProjection = attemptProjection;
exports.launchFallbackScope = launchFallbackScope;
exports.fallbackGen1Fixture = fallbackGen1Fixture;
