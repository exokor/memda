'use strict';

// Usage-ledger invariants: the whole scan pipeline over synthetic
// JSONL transcripts built under os.tmpdir().
//
//   scanLines(parser markers) -> JSON.parse -> parser.line() -> parser.drain() -> store.upsertBatch
//
// Asserts (a) idempotent re-ingest, (b) the stored rollup equals a fresh GROUP BY,
// (c) no usage_calls row carries an empty session_id, and file-order independence
// (subagent before its main file converges to the same rollup).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scanLines } = require('../lib/usage-ledger/line-scanner');
const { claudeFileIdentity, createClaudeFileParser, parseClaudeAgentMeta, CLAUDE_MARKERS } = require('../lib/usage-ledger/claude-parse');
const { createCodexFileParser, CODEX_MARKERS } = require('../lib/usage-ledger/codex-parse');
const { openUsageLedger } = require('../lib/usage-ledger/store');
const { createUsageIngestor } = require('../lib/usage-ledger/ingest');

const TMP_DIRS = [];
const STORES = [];

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-ledger-invariants-'));
  TMP_DIRS.push(dir);
  return dir;
}

after(() => {
  for (const store of STORES) {
    try {
      store.close();
    } catch {
      /* expected: a test may already have closed it */
    }
  }
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return filePath;
}

// --- synthetic transcripts ---------------------------------------------------

function claudeMainRecords() {
  const call = (id, requestId, ts, tokens, content) => ({
    type: 'assistant',
    requestId,
    timestamp: ts,
    message: {
      id,
      model: 'claude-opus-4-6',
      stop_reason: content ? 'tool_use' : 'end_turn',
      content: content || [],
      usage: tokens,
    },
  });
  return [
    { type: 'user', uuid: 'u_a', promptId: 'pA', timestamp: '2026-10-12T10:00:00.000Z', message: { role: 'user', content: 'do the thing' } },
    // One call (msg_m1) written across TWO lines: the parser dedups on call_key.
    call('msg_m1', 'req_1', '2026-10-12T10:00:01.000Z', { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, null),
    { type: 'assistant', requestId: 'req_1', timestamp: '2026-10-12T10:00:01.100Z', message: { id: 'msg_m1', model: 'claude-opus-4-6', stop_reason: 'end_turn', content: [], usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
    call('msg_m2', 'req_2', '2026-10-12T10:00:02.000Z', { input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 30 }, null),
    { type: 'user', uuid: 'u_n', promptId: 'pN', timestamp: '2026-10-12T10:00:03.000Z', message: { role: 'user', content: '<task-notification>\n<summary>done</summary>\n</task-notification>' } },
    {
      type: 'assistant',
      requestId: 'req_3',
      timestamp: '2026-10-12T10:00:04.000Z',
      message: {
        id: 'msg_m3',
        model: 'claude-sonnet-4-5',
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_T', name: 'Agent', input: {} }],
        usage: { input_tokens: 300, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
    { type: 'user', uuid: 'u_tr', timestamp: '2026-10-12T10:00:05.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_T', content: 'ok' }] } },
    call('msg_m4', 'req_4', '2026-10-12T10:00:06.000Z', { input_tokens: 400, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, null),
    { type: 'user', uuid: 'u_b', promptId: 'pB', timestamp: '2026-10-12T10:00:07.000Z', message: { role: 'user', content: 'and now this' } },
    call('msg_m5', 'req_5', '2026-10-12T10:00:08.000Z', { input_tokens: 500, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, null),
    { type: 'cost-state', sessionId: 'sid-1', totalCostUSD: 1.5, modelUsage: { 'claude-opus-4-6': { inputTokens: 800 } } },
  ];
}

function claudeSubagentRecords() {
  return [
    {
      type: 'assistant',
      requestId: 'req_s1',
      timestamp: '2026-10-12T10:00:09.000Z',
      message: {
        id: 'msg_sub1',
        model: 'claude-sonnet-4-5',
        stop_reason: null,
        content: [{ type: 'text', text: 'working' }],
        usage: { input_tokens: 2000, output_tokens: 40, cache_read_input_tokens: 1500, cache_creation_input_tokens: 0 },
      },
    },
  ];
}

function codexRecords() {
  const record = (n, ts, usage) => ({
    type: 'token_usage_record',
    timestamp: ts,
    payload: {
      thread_id: 'thread-c',
      turn_id: 'turn-1',
      session_id: 'sess-c',
      root_turn_id: 'root-turn-1',
      response_id: `resp-${n}`,
      usage,
    },
  });
  return [
    { type: 'session_meta', timestamp: '2026-10-12T11:00:00.000Z', payload: { session_id: 'sess-c', id: 'thread-c' } },
    { type: 'turn_context', timestamp: '2026-10-12T11:00:01.000Z', payload: { turn_id: 'turn-1', root_turn_id: 'root-turn-1', model: 'gpt-5.6-terra' } },
    record(1, '2026-10-12T11:00:02.000Z', { input_tokens: 1000, cached_input_tokens: 800, cache_write_input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 12 }),
    record(2, '2026-10-12T11:00:03.000Z', { input_tokens: 2000, cached_input_tokens: 1500, cache_write_input_tokens: 0, output_tokens: 80, reasoning_output_tokens: 20 }),
    record(3, '2026-10-12T11:00:04.000Z', { input_tokens: 500, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 }),
  ];
}

// A fixture tree: main + subagent + its .meta.json + a codex rollout.
function buildFixtureTree() {
  const root = makeTmpDir();
  const mainPath = writeJsonl(path.join(root, 'projects', '-proj', 'sid-1.jsonl'), claudeMainRecords());
  const subagentPath = writeJsonl(path.join(root, 'projects', '-proj', 'sid-1', 'subagents', 'agent-a1.jsonl'), claudeSubagentRecords());
  const metaPath = path.join(root, 'projects', '-proj', 'sid-1', 'subagents', 'agent-a1.meta.json');
  fs.writeFileSync(metaPath, JSON.stringify({ toolUseId: 'toolu_T', agentType: 'Explore', description: 'find the thing' }));
  const codexPath = writeJsonl(path.join(root, 'codex', 'rollout-1.jsonl'), codexRecords());
  return { root, mainPath, subagentPath, codexPath };
}

// --- pipeline ----------------------------------------------------------------

function headSha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf.subarray(0, Math.min(buf.length, 4096))).digest('hex');
}

function checkpointFor(filePath, scan, state) {
  const st = fs.statSync(filePath);
  return {
    head_sha256: headSha256(filePath),
    read_offset: scan.endOffset,
    size_seen: st.size,
    mtime_ms: Math.round(st.mtimeMs),
    parser_version: 1,
    state_json: JSON.stringify(state),
    skipped_lines_delta: scan.linesSkippedOversize,
    status: 'current',
    error: null,
  };
}

function ingestClaude(store, filePath) {
  const identity = claudeFileIdentity(filePath);
  const parser = createClaudeFileParser({ sessionId: identity.sessionId, agentId: identity.agentId });
  const scan = scanLines(filePath, { markers: CLAUDE_MARKERS, from: 0 }, (line, offset) => {
    parser.line(JSON.parse(line.toString('utf8')), offset);
  });
  const batch = parser.drain();

  const agents = [];
  if (identity.agentId) {
    const meta = JSON.parse(fs.readFileSync(filePath.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    agents.push(parseClaudeAgentMeta(meta, { sessionId: identity.sessionId, agentId: identity.agentId }));
  }

  return store.upsertBatch({
    file: { source_path: filePath, provider: 'claude', session_id: identity.sessionId, agent_id: identity.agentId },
    calls: batch.calls,
    prompts: batch.prompts,
    spawns: batch.spawns,
    agents,
    reported: batch.reported,
    checkpoint: checkpointFor(filePath, scan, batch.state),
  });
}

function ingestCodex(store, filePath) {
  const parser = createCodexFileParser({});
  const scan = scanLines(filePath, { markers: CODEX_MARKERS, from: 0 }, (line, offset) => {
    parser.line(JSON.parse(line.toString('utf8')), offset);
  });
  const batch = parser.drain();
  return store.upsertBatch({
    file: { source_path: filePath, provider: 'codex', session_id: 'sess-c', agent_id: '' },
    calls: batch.calls,
    prompts: batch.prompts,
    spawns: batch.spawns,
    agents: batch.agents || [],
    reported: batch.reported,
    checkpoint: checkpointFor(filePath, scan, batch.state),
  });
}

// `order` says which file is ingested first; the subagent's main file always
// supplies the spawn the rollup joins through.
function ingestEverything(store, tree, order = ['main', 'subagent', 'codex']) {
  const ingest = {
    main: () => ingestClaude(store, tree.mainPath),
    subagent: () => ingestClaude(store, tree.subagentPath),
    codex: () => ingestCodex(store, tree.codexPath),
  };
  for (const key of order) ingest[key]();
}

function dump(store, sql) {
  return JSON.stringify(store.db.prepare(sql).all());
}

function freshRollup(db, sessionIds) {
  return db
    .prepare(
      `SELECT c.session_id, COALESCE(c.prompt_id, s.prompt_id, '') AS prompt_id, c.agent_id,
              COALESCE(c.model, 'unknown') AS model, count(*) AS calls, sum(c.input) AS input,
              sum(c.output) AS output, sum(c.output_final = 0) AS output_lower_bound,
              sum(c.cache_read) AS cache_read, sum(c.cache_write_5m) AS cache_write_5m,
              sum(c.cache_write_1h) AS cache_write_1h, sum(c.reasoning) AS reasoning,
              sum(c.cost_micros) AS cost_micros, sum(c.cost_micros IS NULL) AS unpriced_calls,
              min(c.ts) AS first_ts, max(c.ts) AS last_ts
       FROM usage_calls c
       LEFT JOIN usage_agents a ON a.session_id = c.session_id AND a.agent_id = c.agent_id
       LEFT JOIN usage_spawns s ON s.session_id = c.session_id AND s.tool_use_id = a.parent_tool_use_id
       WHERE c.session_id IN (SELECT value FROM json_each(@sessions))
       GROUP BY 1, 2, 3, 4
       ORDER BY 1, 2, 3, 4`
    )
    .all({ sessions: JSON.stringify(sessionIds) });
}

function storedRollup(db, sessionIds) {
  return db
    .prepare(
      `SELECT * FROM usage_rollup WHERE session_id IN (SELECT value FROM json_each(@sessions))
       ORDER BY session_id, prompt_id, agent_id, model`
    )
    .all({ sessions: JSON.stringify(sessionIds) });
}

const SESSIONS = ['sid-1', 'sess-c'];
const ORDER_BY_CALLS = 'SELECT * FROM usage_calls ORDER BY call_key';
const ORDER_BY_ROLLUP = 'SELECT * FROM usage_rollup ORDER BY 1, 2, 3, 4';
const FILE_COLUMNS_NO_UPDATED = [
  'file_id', 'source_path', 'provider', 'session_id', 'agent_id', 'head_sha256', 'read_offset',
  'size_seen', 'mtime_ms', 'parser_version', 'state_json', 'skipped_lines', 'status', 'error',
].join(', ');

test('(a) ingesting everything twice from scratch is byte-identical', () => {
  const tree = buildFixtureTree();
  const store = openUsageLedger(path.join(tree.root, 'usage.db'));
  STORES.push(store);

  ingestEverything(store, tree);
  const firstCalls = dump(store, ORDER_BY_CALLS);
  const firstRollup = dump(store, ORDER_BY_ROLLUP);
  // updated_at is Date.now() by contract, so the byte-identical check excludes it
  // (every other checkpoint column must converge).
  const filesSql = `SELECT ${FILE_COLUMNS_NO_UPDATED} FROM usage_files ORDER BY source_path`;
  const firstFiles = dump(store, filesSql);

  // Sanity: the pipeline actually produced facts (5 main + 1 subagent + 3 codex).
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 9);

  ingestEverything(store, tree);
  assert.equal(dump(store, ORDER_BY_CALLS), firstCalls);
  assert.equal(dump(store, ORDER_BY_ROLLUP), firstRollup);
  assert.equal(dump(store, filesSql), firstFiles);
});

test('(a2) a re-read that carries the checkpoint state is also byte-identical', () => {
  const tree = buildFixtureTree();
  const store = openUsageLedger(path.join(tree.root, 'usage.db'));
  STORES.push(store);

  ingestEverything(store, tree);
  const firstCalls = dump(store, ORDER_BY_CALLS);
  const firstRollup = dump(store, ORDER_BY_ROLLUP);

  // Re-read the main file the way a resume would: same parser state restored from
  // state_json.
  const restored = JSON.parse(store.getFile(tree.mainPath).state_json);
  const identity = claudeFileIdentity(tree.mainPath);
  const parser = createClaudeFileParser({ sessionId: identity.sessionId, agentId: identity.agentId, state: restored });
  const scan = scanLines(tree.mainPath, { markers: CLAUDE_MARKERS, from: 0 }, (line, offset) => {
    parser.line(JSON.parse(line.toString('utf8')), offset);
  });
  const batch = parser.drain();
  store.upsertBatch({
    file: { source_path: tree.mainPath, provider: 'claude', session_id: identity.sessionId, agent_id: '' },
    calls: batch.calls,
    prompts: batch.prompts,
    spawns: batch.spawns,
    reported: batch.reported,
    checkpoint: checkpointFor(tree.mainPath, scan, batch.state),
  });

  assert.equal(dump(store, ORDER_BY_CALLS), firstCalls);
  assert.equal(dump(store, ORDER_BY_ROLLUP), firstRollup);
});

test('(b) the stored rollup equals a fresh GROUP BY', () => {
  const tree = buildFixtureTree();
  const store = openUsageLedger(path.join(tree.root, 'usage.db'));
  STORES.push(store);

  ingestEverything(store, tree);
  assert.deepEqual(storedRollup(store.db, SESSIONS), freshRollup(store.db, SESSIONS));

  // The subagent call resolves its prompt through its spawn: prompt pA.
  const subRow = store.db
    .prepare("SELECT * FROM usage_rollup WHERE session_id = 'sid-1' AND agent_id = 'a1'")
    .get();
  assert.ok(subRow, 'the subagent rollup row exists');
  assert.equal(subRow.prompt_id, 'pA');
});

test('(c) no usage_calls row has an empty session_id', () => {
  const tree = buildFixtureTree();
  const store = openUsageLedger(path.join(tree.root, 'usage.db'));
  STORES.push(store);

  ingestEverything(store, tree);
  const empty = store.db.prepare("SELECT count(*) AS n FROM usage_calls WHERE session_id = ''").get().n;
  assert.equal(empty, 0);
  const nulled = store.db.prepare('SELECT count(*) AS n FROM usage_calls WHERE session_id IS NULL').get().n;
  assert.equal(nulled, 0);
});

test('order independence: subagent before main gives the same final rollup', () => {
  const treeA = buildFixtureTree();
  const storeA = openUsageLedger(path.join(treeA.root, 'usage.db'));
  STORES.push(storeA);
  ingestEverything(storeA, treeA, ['main', 'subagent', 'codex']);

  const treeB = buildFixtureTree();
  const storeB = openUsageLedger(path.join(treeB.root, 'usage.db'));
  STORES.push(storeB);
  ingestEverything(storeB, treeB, ['subagent', 'main', 'codex']);

  // Paths differ between the two trees, so compare the fact- and rollup-level
  // projections that must not depend on file order.
  const rollupA = storeA.db.prepare(ORDER_BY_ROLLUP).all();
  const rollupB = storeB.db.prepare(ORDER_BY_ROLLUP).all();
  assert.deepEqual(rollupB, rollupA);

  const callsA = storeA.db.prepare('SELECT call_key, session_id, agent_id, prompt_id, input, output, output_final FROM usage_calls ORDER BY call_key').all();
  const callsB = storeB.db.prepare('SELECT call_key, session_id, agent_id, prompt_id, input, output, output_final FROM usage_calls ORDER BY call_key').all();
  assert.deepEqual(callsB, callsA);

  assert.deepEqual(storedRollup(storeB.db, SESSIONS), freshRollup(storeB.db, SESSIONS));
});


// Two DIFFERENT sessions can legitimately carry
// the same provider response id, and a response with no requestId at all is still a call.
// The response identity is session-scoped, so neither collapses into the other, and the
// stored rollup still equals a fresh derivation.
test('(d) two sessions sharing a response id keep two calls, and a requestId is not identity', () => {
  const tree = makeTmpDir();
  const sessionA = 'aaaa1111-0000-7000-8000-000000000001';
  const sessionB = 'bbbb2222-0000-7000-8000-000000000002';

  const record = (output, withRequest) => {
    const line = {
      type: 'assistant',
      timestamp: '2026-10-14T09:00:00.000Z',
      message: {
        id: 'glm_shared_response',
        model: 'glm-5-3',
        stop_reason: 'end_turn',
        content: [],
        usage: { input_tokens: 100, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    };
    if (withRequest) line.requestId = 'req-a';
    return line;
  };

  // Both sessions replay the SAME response id twice; session A also carries a requestId.
  const fileA = writeJsonl(path.join(tree, 'projects', `${sessionA}.jsonl`), [
    { type: 'user', uuid: 'u-a', timestamp: '2026-10-14T08:59:59.000Z', message: { role: 'user', content: 'session A' } },
    record(5, true),
    record(9, true),
  ]);
  const fileB = writeJsonl(path.join(tree, 'projects', `${sessionB}.jsonl`), [
    { type: 'user', uuid: 'u-b', timestamp: '2026-10-14T08:59:59.000Z', message: { role: 'user', content: 'session B' } },
    record(4, false),
    record(40, false),
  ]);

  const store = openUsageLedger(path.join(tree, 'usage.db'));
  STORES.push(store);
  ingestClaude(store, fileA);
  ingestClaude(store, fileB);

  const calls = store.db.prepare('SELECT * FROM usage_calls ORDER BY call_key').all();
  assert.equal(calls.length, 2, 'one call per session, not one per response id');
  assert.deepEqual(calls.map((row) => row.call_key), [
    `claude:${sessionA}::glm_shared_response`,
    `claude:${sessionB}::glm_shared_response`,
  ]);
  assert.deepEqual(calls.map((row) => row.output), [9, 40], 'each session keeps its own max snapshot');
  assert.deepEqual(calls.map((row) => row.request_id), ['req-a', null]);
  assert.deepEqual(calls.map((row) => row.identity_conflict), [0, 0]);

  assert.deepEqual(storedRollup(store.db, [sessionA, sessionB]), freshRollup(store.db, [sessionA, sessionB]));
});

// --- Meta-test: the destructive re-read is GONE -----------------------------------------------
//
// The incident: Claude Code rewrites a compacted transcript in place -- everything before the last
// compact boundary is dropped -- and renames the new bytes over the path, so the ledger re-reads
// from 0 and sees FEWER rows than the reading that wrote the stored facts. Before the fix that re-read
// deleted every fact the file had written; nothing remaining could re-create the usage.
//
// The invariant asserted here is the one that survives every slicing: through a vendor rewrite, a
// sliced re-read, and a mid-way restart, the fact set never shrinks, and the facts whose source
// rows are still present are exactly what a fresh reading of those bytes produces.
test('(e): a vendor rewrite read whole, sliced, and restarted mid-way never loses a fact', () => {
  const root = makeTmpDir();
  const sessionId = 'sid-rewrite';
  const main = path.join(root, 'projects', '-proj', `${sessionId}.jsonl`);

  const pad = (n) => 'pad '.repeat(n);
  const human = (uuid, promptId, text, ts) => (
    { type: 'user', uuid, promptId, timestamp: ts, message: { role: 'user', content: text } }
  );
  const boundary = (uuid, promptId, ts) => ({
    type: 'user', uuid, promptId, isCompactSummary: true, isVisibleInTranscriptOnly: true,
    timestamp: ts, message: { role: 'user', content: 'continued from a previous conversation' },
  });
  const call = (id, requestId, ts, output, content = []) => ({
    type: 'assistant',
    requestId,
    timestamp: ts,
    message: {
      id,
      model: 'claude-opus-4-6',
      stop_reason: 'end_turn',
      content,
      usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });

  // A is the pre-compaction prefix the vendor is about to delete.
  const segmentA = [
    human('u-a', 'pA', 'the first task', '2026-10-20T09:00:00.000Z'),
    call('msg_a1', 'req_a1', '2026-10-20T09:00:01.000Z', 11),
  ];
  const segmentB = [boundary('u-b', 'pB', '2026-10-20T09:00:05.000Z')];
  const segmentC = [
    human('u-c', 'pC', 'the second task', '2026-10-20T09:00:06.000Z'),
    call('msg_c1', 'req_c1', '2026-10-20T09:00:07.000Z', 7, [{ type: 'text', text: pad(400) }]),
    call('msg_c2', 'req_c2', '2026-10-20T09:00:08.000Z', 3, [{ type: 'text', text: pad(400) }]),
  ];

  writeJsonl(main, [...segmentA, ...segmentB, ...segmentC]);
  const store = openUsageLedger(path.join(root, 'usage.db'));
  STORES.push(store);
  const ingestor = createUsageIngestor({ store });
  assert.equal(ingestor.ingestFile(main).done, true);

  const FACTS = ['usage_calls', 'usage_prompts', 'usage_prompt_aliases', 'usage_spawns', 'usage_delegations', 'usage_delegation_attempts'];
  const facts = () => {
    const out = {};
    for (const table of FACTS) out[table] = store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    return out;
  };
  const count = (table, where, params = {}) => store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get(params).n;
  const scratch = () => ({
    prior: count('usage_reread_prior', '1 = 1'),
    seen: count('usage_reread_seen', '1 = 1'),
  });

  const before = facts();
  const rollupBefore = dump(store, ORDER_BY_ROLLUP);
  assert.equal(before.usage_calls, 3, 'the first reading stored A + C');
  assert.ok(before.usage_prompts >= 3);

  // The vendor's rewrite: A's rows are gone and the new bytes land on the SAME path.
  const vendor = path.join(root, 'vendor.tmp');
  writeJsonl(vendor, [...segmentB, ...segmentC]);
  fs.renameSync(vendor, main);

  // A pass with a budget below the scanner's 1 MiB chunk advances one line per call, so this really
  // is a sliced re-read -- and no slice may shrink the fact set.
  let previous = facts();
  const step = (maxBytes) => {
    const result = ingestor.ingestFile(main, { maxBytes });
    const now = facts();
    for (const table of FACTS) {
      assert.ok(now[table] >= previous[table], `${table} never shrinks (${now[table]} < ${previous[table]})`);
    }
    previous = now;
    return result;
  };

  assert.equal(step(1024).done, false, 'slice 1 (the boundary) stops before EOF');
  assert.equal(step(1024).done, false, 'slice 2 (the prompt) stops before EOF');

  // The head changes under the pass: the next call restarts from 0 and drops the abandoned
  // attempt's observations (the snapshot survives).
  fs.writeFileSync(main, fs.readFileSync(main, 'utf8').replace('continued from', 'continued again from'));
  let last = step(1024);
  let guard = 0;
  while (!last.done && guard < 20) {
    last = step(1024);
    guard += 1;
  }
  assert.equal(last.done, true, 'the pass reaches EOF');

  // Nothing was lost, the totals did not move, and both scratch tables were cleared at EOF.
  const after = facts();
  for (const table of FACTS) {
    assert.ok(after[table] >= before[table], `${table} did not shrink (${after[table]} vs ${before[table]})`);
  }
  assert.deepEqual(after, before, 'the fact set is exactly the one A + B + C produced');
  assert.equal(dump(store, ORDER_BY_ROLLUP), rollupBefore, 'the rollup did not move with the rewrite');
  assert.deepEqual(scratch(), { prior: 0, seen: 0 }, 'both re-read scratch tables are empty at EOF');

  // A's facts survive precisely because their source rows are gone.
  assert.equal(count('usage_calls', 'call_key = @key', { key: `claude:${sessionId}::msg_a1` }), 1);
  assert.equal(count('usage_prompts', 'session_id = @s AND prompt_id = @p', { s: sessionId, p: 'pA' }), 1);

  // And the facts whose source rows are still present are exactly what a fresh reading yields: the
  // only key the re-read store has that a fresh ingest of the same bytes does not is A's call.
  const freshDir = path.join(root, 'fresh');
  const freshPath = path.join(freshDir, 'projects', '-proj', `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(freshPath), { recursive: true });
  fs.copyFileSync(main, freshPath);
  const freshStore = openUsageLedger(path.join(freshDir, 'usage.db'));
  STORES.push(freshStore);
  assert.equal(createUsageIngestor({ store: freshStore }).ingestFile(freshPath).done, true);

  const keys = (s) => s.db.prepare('SELECT call_key FROM usage_calls ORDER BY call_key').all().map((row) => row.call_key);
  const reReadKeys = keys(store);
  const freshKeys = keys(freshStore);
  assert.deepEqual(
    reReadKeys.filter((key) => !freshKeys.includes(key)),
    [`claude:${sessionId}::msg_a1`],
    'the only fact beyond a fresh reading is the one whose source row the vendor deleted',
  );
  for (const key of freshKeys) assert.ok(reReadKeys.includes(key), `${key} survived the rewrite`);
});
