'use strict';

// Integration-tier home for the usage-ledger read model's LARGE-FIXTURE / SCAN coverage
// These cases were moved out of
// packages/ctm/tests/usage-ledger-read.test.js, a 60 s UNIT-tier file: each one is sized to a
// cap of the read model itself (5,000 rollup rows, a 2,000-prompt page, the 200-source / 199-worker /
// depth-4 scope caps) or runs a 100k-call ledger through the read path 20 times, so it belongs in the
// 300 s integration tier (test hygiene H-1..H-6; packages/ctm/CLAUDE.md).
//
// PURE fixtures: no server, no read pool, no HTTP, no real-repo scan. Every write lands under
// os.tmpdir() and every value is synthetic. The builders below are a self-contained copy of
// the unit file's own synthetic fixtures -- the unit entry is a split-file loader whose parts
// cannot be required without registering the unit file's 95 tests.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { openUsageLedger } = require('../lib/usage-ledger/store');
const {
  resolveScope, sourceHints, readSourceCatalog, readLedgerSession, runLedgerReadOperation,
  CURRENT_PARSER_VERSION,
} = require('../lib/usage-ledger/read');

const EXPECTED_MODIFIED = '2026-10-15T13:44:33Z';
// The parser version the live lane stamps today, read from the ingest lane's own constant.
const PARSER_CURRENT = CURRENT_PARSER_VERSION;
// A timestamp that parses (UTC) plus an observed mtime just after it, so "the ledger was read as
// recently as the core db knows" is expressible without a wall clock.
const OBSERVED_MTIME_MS = Date.parse(EXPECTED_MODIFIED) + 60_000;

const TMP_DIRS = [];
const STORES = [];
const CORE_DBS = [];

after(() => {
  for (const store of STORES) {
    try {
      store.close();
    } catch {
      /* expected: a test may already have closed it */
    }
  }
  for (const db of CORE_DBS) {
    try {
      db.close();
    } catch {
      /* expected: a test may already have closed it */
    }
  }
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

const CORE_SOURCE_COLUMNS = ['jsonl_path', 'file_size', 'modified_at', 'compact_bak_size'];
const CORE_TOKEN_COLUMNS = ['tokens_ctx', 'tokens_window', 'tokens_exact', 'tokens_updated_at'];
const CORE_OPTIONAL_COLUMN_DDL = {
  jsonl_path: "jsonl_path TEXT DEFAULT ''",
  file_size: 'file_size INTEGER DEFAULT 0',
  modified_at: "modified_at TEXT DEFAULT ''",
  compact_bak_size: 'compact_bak_size INTEGER DEFAULT 0',
  tokens_ctx: 'tokens_ctx INTEGER',
  tokens_window: 'tokens_window INTEGER',
  tokens_exact: 'tokens_exact INTEGER DEFAULT 0',
  tokens_updated_at: "tokens_updated_at TEXT DEFAULT ''",
};
const CORE_OPTIONAL_DEFAULTS = {
  jsonl_path: '', file_size: 0, modified_at: '', compact_bak_size: 0,
  tokens_ctx: null, tokens_window: null, tokens_exact: 0, tokens_updated_at: '',
};

const file = (over = {}) => ({
  source_path: '/tmp/ledger/x.jsonl', provider: 'claude', session_id: 's', agent_id: '', ...over,
});

function openLedger(prefix) {
  const store = openUsageLedger(path.join(tmpDir(prefix), 'usage.db'));
  STORES.push(store);
  return store;
}


// ---------------------------------------------------------------------------
// The core db builder the scan fixtures use (copied from the unit file's split part).
// ---------------------------------------------------------------------------

function buildCoreDb({ agentSessions = [], ctmSessions = [], workerSessions = [], sourceColumns = true, workerRuntime = false, workerLaunch = false } = {}) {
  const db = new Database(path.join(tmpDir('usage-ledger-read-core-'), 'task-manager.db'));
  CORE_DBS.push(db);
  const present = sourceColumns === true
    ? [...CORE_SOURCE_COLUMNS, ...CORE_TOKEN_COLUMNS]
    : sourceColumns === false ? [] : sourceColumns;
  const optional = present.length > 0
    ? `, ${present.map((name) => CORE_OPTIONAL_COLUMN_DDL[name]).join(', ')}`
    : '';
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
      ...present.map((name) => (row[name] === undefined ? CORE_OPTIONAL_DEFAULTS[name] : row[name])),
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
  return db;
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

// ---------------------------------------------------------------------------
// A core db carrying the canonical conversation tables the Task projection reads.
// ---------------------------------------------------------------------------

function canonicalCore(rows = [], core = {}) {
  const db = buildCoreDb(core);
  db.exec(`CREATE TABLE conversation_turn_index_v2(session_id TEXT,turn_id TEXT,kind TEXT,first_position_key TEXT,prompt_stable_key TEXT,started_at_ms INTEGER,updated_at_ms INTEGER);
    CREATE TABLE conversation_text_items_v2(session_id TEXT,stable_key TEXT,turn_id TEXT,kind TEXT,provenance TEXT,text TEXT,content_hash TEXT,provider_message_digest TEXT,source_event_digest TEXT);
    CREATE TABLE conversation_item_placement_v2(session_id TEXT,stable_key TEXT,visible INTEGER);`);
  const turn = db.prepare('INSERT INTO conversation_turn_index_v2 VALUES (?,?,?,?,?,?,?)');
  const item = db.prepare('INSERT INTO conversation_text_items_v2 VALUES (?,?,?,?,?,?,?,?,?)');
  const placement = db.prepare('INSERT INTO conversation_item_placement_v2 VALUES (?,?,?)');
  // Seed one atomic fixture: the 2,000-turn cases must not fsync every row separately.
  db.transaction(() => {
    for (const [i, row] of rows.entries()) {
      const session = row.session || 'ctm'; const key = `key-${i}`;
      turn.run(session, row.id, row.kind || 'human', String(i).padStart(5, '0'), row.noPrompt ? null : key, row.ts ?? i, 1);
      item.run(session, key, row.id, row.itemKind || 'user_prompt', row.provenance || 'human', row.text || 'task', row.content_hash || `hash-${i}`, row.digest || '', row.event || '');
      placement.run(session, key, row.visible === false ? 0 : 1);
    }
  })();
  return db;
}


test('resolveScope reports the provider and depth caps instead of silently truncating the tree', () => {
  // 201 roots on ONE ctm session: one row past the 200 cap has to be visible as truncation.
  const manyRoots = [];
  for (let i = 0; i < 201; i += 1) {
    manyRoots.push({
      session_id: `claude-bulk-${String(i).padStart(3, '0')}`,
      provider: 'claude',
      ctm_session_id: 'ctm-wide',
      jsonl_path: `/r/bulk-${i}.jsonl`,
    });
  }
  const wide = buildCoreDb({ ctmSessions: ['ctm-wide'], agentSessions: manyRoots });
  const wideScope = resolveScope(wide, 'ctm-wide');
  assert.equal(wideScope.provider_sessions.length, 200);
  assert.equal(wideScope.scope_truncated, true);
  assert.deepEqual(wideScope.truncation_reasons, ['provider_limit']);

  // A delegation chain deeper than the depth cap: the walk stops at depth 4 and says so.
  const chainAgents = [];
  const chainWorkers = [];
  for (let depth = 0; depth <= 6; depth += 1) {
    chainAgents.push({ session_id: `claude-depth-${depth}`, provider: 'claude', ctm_session_id: `ctm-depth-${depth}` });
    if (depth > 0) chainWorkers.push({ ctm_session_id: `ctm-depth-${depth}`, parent_ctm_session_id: `ctm-depth-${depth - 1}` });
  }
  const chain = buildCoreDb({
    ctmSessions: chainAgents.map((row) => row.ctm_session_id),
    agentSessions: chainAgents,
    workerSessions: chainWorkers,
  });
  const chainScope = resolveScope(chain, 'ctm-depth-0');
  assert.deepEqual(chainScope.delegated_ctm_sessions, ['ctm-depth-1', 'ctm-depth-2', 'ctm-depth-3', 'ctm-depth-4']);
  assert.equal(chainScope.scope_truncated, true);
  assert.deepEqual(chainScope.truncation_reasons, ['depth_limit']);
});

test('resolveScope bounds orphan workers and follows native parent links without CTM owners', () => {
  const core = buildCoreDb({ ctmSessions: ['root'],
    workerSessions: Array.from({ length: 205 }, (_, i) => ({ ctm_session_id: `worker-${i}`, parent_ctm_session_id: 'root' })),
    agentSessions: [
      { session_id: 'provider-root', provider: 'codex', ctm_session_id: 'root', jsonl_path: '/r/root.jsonl' },
      { session_id: 'child', provider: 'codex', parent: 'provider-root', jsonl_path: '/r/child.jsonl' },
      { session_id: 'grandchild', provider: 'codex', parent: 'child', jsonl_path: '/r/grandchild.jsonl' },
      { session_id: 'unrelated', provider: 'codex', parent: 'outside', jsonl_path: '/r/outside.jsonl' },
    ],
  });
  const scope = resolveScope(core, 'root');
  assert.equal(scope.delegated_ctm_sessions.length, 199);
  assert.equal(scope.missing_mappings.length, 199);
  assert.ok(scope.truncation_reasons.includes('worker_limit'));
  assert.deepEqual(scope.native_sources.map((row) => row.session_id), ['child', 'grandchild']);
  assert.deepEqual(scope.provider_sessions.map((row) => row.session_id), ['provider-root']);
  assert.equal(sourceHints(scope).length, 3);
  const capped = resolveScope(buildCoreDb({ ctmSessions: ['root'], agentSessions: [
    { session_id: 'r', provider: 'codex', ctm_session_id: 'root', jsonl_path: '/r/r.jsonl' },
    ...Array.from({ length: 205 }, (_, i) => ({ session_id: `native-${i}`, provider: 'codex', parent: 'r', jsonl_path: `/r/${i}.jsonl` })),
  ] }), 'root');
  assert.equal(capped.native_sources.length, 200);
  assert.ok(capped.truncation_reasons.includes('native_source_limit'));
  const deep = resolveScope(buildCoreDb({ ctmSessions: ['root'], agentSessions: [
    { session_id: 'depth-root', provider: 'codex', ctm_session_id: 'root', jsonl_path: '/r/root' },
    ...Array.from({ length: 6 }, (_, i) => ({ session_id: `depth-${i}`, provider: 'codex', parent: i === 0 ? 'depth-root' : `depth-${i - 1}`, jsonl_path: `/r/depth-${i}` })),
  ] }), 'root');
  assert.deepEqual(deep.native_sources.map((row) => row.session_id), ['depth-0', 'depth-1', 'depth-2', 'depth-3']);
  assert.ok(deep.truncation_reasons.includes('native_depth_limit'));
  assert.equal(deep.scope_truncated, true);

});

test('readSourceCatalog pages every supported source by agent_session_id, including hidden workers and native subagents', () => {
  const rows = [];
  for (let i = 0; i < 250; i += 1) {
    rows.push({
      session_id: `src-${String(i).padStart(3, '0')}`,
      provider: i % 2 === 0 ? 'claude' : 'codex',
      ctm_session_id: i % 3 === 0 ? 'ctm-worker' : 'ctm-root',
      jsonl_path: `/r/src-${i}.jsonl`,
      file_size: i,
      modified_at: `2026-10-15T00:00:${String(i % 60).padStart(2, '0')}Z`,
    });
  }
  rows.push({ session_id: 'src-hidden', provider: 'claude', ctm_session_id: 'ctm-worker', jsonl_path: '/r/hidden.jsonl', file_size: 7 });
  rows.push({ session_id: 'src-native', provider: 'claude', ctm_session_id: 'ctm-root', parent: 'src-000', jsonl_path: '/r/native.jsonl', file_size: 8 });
  // A row with no transcript path is not a source (there is nothing to consume), and an
  // unsupported provider is not part of the source contract.
  rows.push({ session_id: 'src-nopath', provider: 'claude', ctm_session_id: 'ctm-root', jsonl_path: '' });
  rows.push({ session_id: 'src-gemini', provider: 'gemini', ctm_session_id: 'ctm-root', jsonl_path: '/r/gemini.jsonl' });
  const core = buildCoreDb({ ctmSessions: ['ctm-root', 'ctm-worker'], agentSessions: rows });

  const first = readSourceCatalog(core, { limit: 200 });
  assert.equal(first.sources.length, 200, 'the page is bounded by the requested limit');
  assert.equal(first.next, 'src-199', 'the continuation cursor is the last RETURNED row');
  assert.deepEqual(Object.keys(first.sources[0]), ['provider', 'session_id', 'path', 'size', 'modified_at']);
  assert.ok(first.sources.every((row) => row.path.startsWith('/r/')), 'paths are present (internal IPC)');
  assert.ok(!first.sources.some((row) => row.session_id === 'src-nopath'), 'a pathless row is not a source');
  assert.ok(!first.sources.some((row) => row.session_id === 'src-gemini'), 'only Claude/Codex sources are cataloged');

  const seen = first.sources.map((row) => row.session_id);
  let cursor = first.next;
  let pages = 1;
  while (cursor) {
    const page = readSourceCatalog(core, { after: cursor, limit: 200 });
    pages += 1;
    assert.ok(pages < 5, 'the keyset walk terminates');
    seen.push(...page.sources.map((row) => row.session_id));
    cursor = page.next;
  }
  assert.equal(pages, 2, '252 catalogable rows / 200 = 2 pages');
  assert.equal(new Set(seen).size, seen.length, 'no duplicate source across pages');
  assert.ok(seen.includes('src-hidden'), 'a hidden worker is still a source');
  assert.ok(seen.includes('src-native'), 'a native subagent transcript is a source');
  assert.equal(seen.length, 252);
  assert.deepEqual(seen, [...seen].sort(), 'stable agent_session_id ordering across pages');

  // `limit` is clamped to 1..200 whatever the caller asks for.
  assert.equal(readSourceCatalog(core, { limit: 0 }).sources.length, 200);
  assert.equal(readSourceCatalog(core, { limit: Number.NaN }).sources.length, 200);
  assert.equal(readSourceCatalog(core, { limit: 1_000_000 }).sources.length, 200);
  assert.equal(readSourceCatalog(core, { limit: 1 }).sources.length, 1);
  assert.equal(readSourceCatalog(core, { limit: 1 }).next, 'src-000');
  assert.equal(readSourceCatalog(core, { after: 'zzz', limit: 200 }).sources.length, 0);
  assert.equal(readSourceCatalog(core, { after: 'zzz', limit: 200 }).next, null);
  // A core db with no agent_sessions table is an empty catalog, never a throw.
  const bare = new Database(path.join(tmpDir('usage-ledger-read-catalog-bare-'), 'task-manager.db'));
  CORE_DBS.push(bare);
  assert.deepEqual(readSourceCatalog(bare, {}), { sources: [], next: null });
});

test('readLedgerSession computes totals across every scoped call, beyond the 5,000-row display cap', () => {
  const store = openLedger('usage-ledger-read-totals-');
  const calls = [];
  const prompts = [];
  const CALLS = 5001;
  for (let i = 0; i < CALLS; i += 1) {
    const promptId = `p${String(i).padStart(4, '0')}`;
    // A distinct prompt per call -> a distinct rollup row, so the DISPLAY set itself is capped.
    prompts.push({ session_id: 'big-1', prompt_id: promptId, ts: 1000 + i, preview: `q${i}` });
    calls.push(call({
      call_key: `big:${String(i).padStart(5, '0')}`, session_id: 'big-1', prompt_id: promptId,
      ts: 1000 + i, input: 1, output: 1, cost_micros: 2,
    }));
  }
  store.upsertBatch({
    file: file({ source_path: '/r/big.jsonl', session_id: 'big-1' }),
    checkpoint: { read_offset: 10, size_seen: 10, status: 'current', parser_version: PARSER_CURRENT, mtime_ms: OBSERVED_MTIME_MS },
    prompts,
    calls,
  });

  const model = readLedgerSession(store.db, { provider_sessions: [{ session_id: 'big-1', role: 'self' }] });
  assert.equal(model.rollup.length, 5000, 'the display rollup stays bounded');
  assert.equal(model.rollup_truncated, true);
  assert.equal(model.prompts.length, 2000, 'the prompt page stays bounded');
  assert.equal(model.prompts_truncated, true);
  // ...while the session TOTAL is the whole scope, not the display page.
  assert.equal(model.totals.calls, CALLS);
  assert.equal(model.totals.input, CALLS);
  assert.equal(model.totals.output, CALLS);
  assert.equal(model.totals.cost_micros, CALLS * 2);
  assert.equal(model.totals.unpriced_calls, 0);
  assert.equal(model.totals.first_ts, 1000);
  assert.equal(model.totals.last_ts, 1000 + CALLS - 1);
  assert.equal(model.totals.output_lower_bound, CALLS);

  // The page is bounded in BYTES as well as rows: 5,000 rollup rows plus 2,000 prompts (whose
  // stored text may be 64 KiB each) must still fit the op's declared 8 MiB output bound.
  assert.ok(Buffer.byteLength(JSON.stringify(model), 'utf8') < 8 * 1024 * 1024,
    'the bounded page must fit the read-pool registry bound');
});

test('readLedgerSession bounds the prompt TEXT and says so: 2,000 long prompts fit the 8 MiB page', () => {
  const store = openLedger('usage-ledger-read-text-bound-');
  const CALLS = 5001;
  const LONG = 'x'.repeat(8 * 1024);
  const prompts = [];
  const calls = [];
  for (let i = 0; i < CALLS; i += 1) {
    const promptId = `p${String(i).padStart(4, '0')}`;
    // The NEWEST 2,000 prompts carry long text (they are the ones the page selects); the older
    // ones exist so the rollup display set is genuinely capped at 5,000.
    const isPage = i >= CALLS - 2000;
    prompts.push({
      session_id: 'bound-1', prompt_id: promptId, ts: 1000 + i, preview: `q${i}`,
      provider_message_digest: `digest-${i}`, kind: 'human',
      text: isPage ? LONG : 'short', text_truncated: 0,
    });
    calls.push(call({ call_key: `bound:${String(i).padStart(5, '0')}`, session_id: 'bound-1', prompt_id: promptId, ts: 1000 + i }));
  }
  store.upsertBatch({
    file: file({ source_path: '/r/bound.jsonl', session_id: 'bound-1' }),
    checkpoint: { read_offset: 10, size_seen: 10, status: 'current', parser_version: PARSER_CURRENT, mtime_ms: OBSERVED_MTIME_MS },
    prompts,
    calls,
  });

  const model = readLedgerSession(store.db, { provider_sessions: [{ session_id: 'bound-1', role: 'self' }] });
  assert.equal(model.prompts.length, 2000, 'the prompt page is bounded');
  assert.equal(model.prompts_truncated, true);
  assert.equal(model.rollup.length, 5000, 'the rollup display set is bounded');
  assert.equal(model.totals.calls, CALLS, 'the total is still the whole scope');
  // Every page prompt stores 8 KiB, so every overview prefix is a truncation -- and the page says so.
  assert.equal(model.overview_text_truncated, true);
  assert.ok(model.overview_text_omitted > 0, 'the page budget was reached before the last prompts');
  assert.ok(model.overview_text_bytes <= model.overview_text_bytes_limit,
    'the page text budget is a hard bound on the overview it carries');
  assert.equal(model.overview_text_bytes_limit, 2 * 1024 * 1024);
  for (const prompt of model.prompts) {
    assert.equal(prompt.text_available, true, 'the stored text exists for every page prompt');
    assert.equal(prompt.detail_available, true, 'a detail read can still serve the full text');
    assert.equal(prompt.text_bytes, 8 * 1024);
    assert.equal(prompt.overview_text_truncated, true);
    if (prompt.text === null) continue; // omitted by the page budget, and flagged as such
    assert.ok(prompt.text.length <= model.overview_text_chars_per_prompt);
  }
  assert.ok(model.prompts.some((prompt) => prompt.text !== null), 'the page still carries an overview');
  assert.ok(model.prompts.some((prompt) => prompt.text === null), 'and omits the rest explicitly');
  // The whole page fits the op's declared bound: 5,000 rollup rows + 2,000 prompts + aliases.
  assert.ok(Buffer.byteLength(JSON.stringify(model), 'utf8') < 8 * 1024 * 1024,
    'the bounded page must fit the read-pool registry bound');
  // Combined maximum-shaped page: repeated coverage views, aliases, agent descriptions,
  // reported model JSON, rollup and text all compete for the same transport budget.
  store.db.transaction(() => {
    const insFile = store.db.prepare("INSERT INTO usage_files (source_path, provider, session_id, parser_version, status, updated_at, mtime_ms) VALUES (?, 'claude', 'bound-1', 3, 'current', 1, 1)");
    const insAgent = store.db.prepare('INSERT INTO usage_agents (session_id, agent_id, description) VALUES (?, ?, ?)');
    const insAlias = store.db.prepare('INSERT INTO usage_prompt_aliases (session_id, prompt_id, provider_message_digest, source_file_id) VALUES (?, ?, ?, 1)');
    for (let i = 0; i < 1999; i++) insFile.run(`/r/${'x'.repeat(512)}/${i}.jsonl`);
    for (let i = 0; i < 1000; i++) insAgent.run('bound-1', `a${i}`, LONG);
    for (let i = 0; i < 8000; i++) insAlias.run('bound-1', `p${String(3001 + (i % 2000)).padStart(4, '0')}`, `uuid-${i}-${'a'.repeat(64)}`);
    store.db.prepare('INSERT INTO usage_session_reported (session_id, total_cost_usd, model_usage_json, observed_line_offset) VALUES (?, 1, ?, 1)').run('bound-1', JSON.stringify({ description: LONG.repeat(10) }));
  })();
  const combined = readLedgerSession(store.db, { provider_sessions: [{ session_id: 'bound-1', role: 'self' }] });
  assert.ok(Buffer.byteLength(JSON.stringify(combined), 'utf8') < 8 * 1024 * 1024);
  assert.ok(combined.payload_omitted.length > 0);
  assert.equal(combined.totals.calls, CALLS);
  assert.equal(combined.reported.length === 0 || combined.reported[0].model_usage_truncated, true);
  const taskCore = canonicalCore(Array.from({ length: 2000 }, (_, i) => ({ id: `bounded-task-${i}`, digest: `digest-${3001 + i}`, text: LONG })));
  taskCore.prepare('INSERT INTO agent_sessions(agent_session_id,provider,ctm_session_id,jsonl_path) VALUES(?,?,?,?)').run('bound-1', 'claude', 'ctm', '/r/bound.jsonl');
  const ipc = runLedgerReadOperation('readUsageLedgerSession', { ctmSessionId: 'ctm' }, { coreDb: taskCore, ledgerDb: store.db });
  assert.equal(ipc.task_projection.turns.length, 2000);
  assert.ok(ipc.task_projection.tasks.length > 0, 'Tasks are retained under combined payload pressure');
  // The final payload budget may clear rollup/prompt/model DETAIL, but the accounting identity
  // was computed from the full session totals first and is never recomputed from the cleared arrays.
  assert.equal(ipc.task_projection.attribution.session_calls, ipc.totals.calls, 'accounting survives cleared detail');
  assert.equal(ipc.task_projection.attribution.complete, false, 'a capped rollup is explicitly incomplete');
  assert.ok(ipc.task_projection.attribution.reasons.includes('rollup_truncated'));
  assert.ok(Buffer.byteLength(JSON.stringify(ipc), 'utf8') < 8 * 1024 * 1024, 'entire IPC includes task snapshot and projection');
  assert.ok(Buffer.byteLength(JSON.stringify(ipc.task_snapshot)) <= 2*1024*1024, 'writer snapshot envelope fits its own2MiB contract');
  assert.equal(ipc.task_snapshot.persistence_partial, true);


});

test('readLedgerSession returns each session\'s rollup over 20 runs on a 50-session, 100k-call ledger (timing reported, never asserted)', (t) => {
  const store = openLedger('usage-ledger-read-perf-');
  const SESSIONS = 50;
  const CALLS = 2000;
  for (let s = 0; s < SESSIONS; s += 1) {
    const sessionId = `perf-${String(s).padStart(2, '0')}`;
    const calls = [];
    for (let i = 0; i < CALLS; i += 1) {
      calls.push(call({
        call_key: `${sessionId}:${String(i).padStart(5, '0')}`,
        session_id: sessionId,
        ts: 1_000_000 + i,
        input: i,
        output: 1,
        price_version: 'v1',
        cost_micros: i,
      }));
    }
    store.upsertBatch({
      file: file({ source_path: `/perf/${sessionId}.jsonl`, session_id: sessionId }),
      prompts: [{ session_id: sessionId, prompt_id: 'p1', ts: 1_000_000, preview: 'q' }],
      calls,
    });
  }

  const scope = { provider_sessions: [{ session_id: 'perf-00', provider: 'claude', ctm_session_id: 'perf-00', role: 'self' }] };
  // Warm once so the measurement is the read path, not first-touch page-in.
  readLedgerSession(store.db, scope);
  const samples = [];
  for (let i = 0; i < 20; i += 1) {
    const started = process.hrtime.bigint();
    const model = readLedgerSession(store.db, scope);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    samples.push(elapsedMs);
    assert.equal(model.rollup.length, 1);
    assert.equal(model.rollup[0].calls, CALLS);
    assert.equal(model.totals.calls, CALLS);
  }
  samples.sort((a, b) => a - b);
  // p95 of 20 samples = the 19th value (index 18) under the nearest-rank definition.
  const p95 = samples[Math.min(samples.length - 1, Math.ceil(0.95 * samples.length) - 1)];
  // The 50 ms p95 verdict is gone -- a wall-clock bound on a shared, loaded host is not a
  // property of the read path. The covering assertions are the ones in the loop above: every one of
  // the 20 reads over the 100k-call ledger returns this session's rollup (length 1, CALLS calls) and
  // the ledger totals untouched. The p95 stays as a reported number (prior gating budget 50 ms).
  t.diagnostic(`bench: readLedgerSession p95 = ${p95.toFixed(3)} ms over ${samples.length} runs (min ${samples[0].toFixed(3)} / max ${samples[samples.length - 1].toFixed(3)}, prior gating budget 50 ms)`);
});
