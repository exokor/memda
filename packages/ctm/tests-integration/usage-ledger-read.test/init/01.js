'use strict';
const S = require('../state');
const ptmpDir = require('../parts/01-tmp-dir');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const EXPECTED_MODIFIED = '2026-10-15T13:44:33Z';



// Usage-ledger read-model tests.
//
// PURE unit tests over temp dbs only (hygiene rule H-7: no in-tree writes):
//   * a minimal CORE db (agent_sessions / ctm_sessions / worker_sessions -- only the
//     columns lib/usage-ledger/read.js resolves scope and source coverage from), and
//   * a real usage.db built through lib/usage-ledger/store.js's openUsageLedger +
//     upsertBatch, exactly as the writer worker fills it.
// No server, no read pool, no HTTP. The perf proxy and the paging-without-dups
// or gaps live here.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.after = __split_t.after; }






{ const __split_t = require('../../../lib/usage-ledger/store'); S.openUsageLedger = __split_t.openUsageLedger; }
{ const __split_t = require('../../../lib/usage-ledger/read'); S.resolveScope = __split_t.resolveScope; S.sourceHints = __split_t.sourceHints; S.readSourceCatalog = __split_t.readSourceCatalog; S.readLedgerSession = __split_t.readLedgerSession; S.readLedgerCalls = __split_t.readLedgerCalls; S.scopeFingerprint = __split_t.scopeFingerprint; S.CURRENT_PARSER_VERSION = __split_t.CURRENT_PARSER_VERSION; }

S.TMP_DIRS = [];
S.STORES = [];
S.CORE_DBS = [];

S.after(() => {
  for (const store of S.STORES) {
    try {
      store.close();
    } catch {
      /* expected: a test may already have closed it to prove re-open behaviour */
    }
  }
  for (const db of S.CORE_DBS) {
    try {
      db.close();
    } catch {
      /* expected: a test may already have closed it */
    }
  }
  for (const dir of S.TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

S.CORE_SOURCE_COLUMNS = ['jsonl_path', 'file_size', 'modified_at', 'compact_bak_size'];
S.CORE_TOKEN_COLUMNS = ['tokens_ctx', 'tokens_window', 'tokens_exact', 'tokens_updated_at'];
S.CORE_OPTIONAL_COLUMN_DDL = {
  jsonl_path: "jsonl_path TEXT DEFAULT ''",
  file_size: 'file_size INTEGER DEFAULT 0',
  modified_at: "modified_at TEXT DEFAULT ''",
  compact_bak_size: 'compact_bak_size INTEGER DEFAULT 0',
  tokens_ctx: 'tokens_ctx INTEGER',
  tokens_window: 'tokens_window INTEGER',
  tokens_exact: 'tokens_exact INTEGER DEFAULT 0',
  tokens_updated_at: "tokens_updated_at TEXT DEFAULT ''",
};
// The value a fixture row gets when it does not name the column itself (typed like the column).
S.CORE_OPTIONAL_DEFAULTS = {
  jsonl_path: '', file_size: 0, modified_at: '', compact_bak_size: 0,
  tokens_ctx: null, tokens_window: null, tokens_exact: 0, tokens_updated_at: '',
};

S.file = (over = {}) => ({
  source_path: '/tmp/ledger/x.jsonl', provider: 'claude', session_id: 's', agent_id: '', ...over,
});

// The parser version the live lane stamps today; a fixture that wants a CURRENT source has to
// carry it, and the pin test below keeps this comparison honest across a parser bump.
S.PARSER_CURRENT = S.CURRENT_PARSER_VERSION;

// A timestamp that parses (UTC) plus observed mtimes on either side of it, so "the ledger was
// read as recently as the core db knows" is expressible without a wall clock.

S.EXPECTED_MODIFIED_MS = Date.parse(EXPECTED_MODIFIED);
S.OBSERVED_MTIME_MS = S.EXPECTED_MODIFIED_MS + 60_000;
S.OLDER_MTIME_MS = S.EXPECTED_MODIFIED_MS - 60_000;

// ---------------------------------------------------------------------------
// The parser-version comparison is pinned to the ingest lane's constant
// ---------------------------------------------------------------------------

S.test('the read model parser version matches the live ingest lane', () => {
  // A bump in lib/usage-ledger/ingest.js without this comparison would silently stop reporting
  // a re-read source as stale.
  assert.equal(S.CURRENT_PARSER_VERSION, require('../../../lib/usage-ledger/ingest').PARSER_VERSION);
});

// ---------------------------------------------------------------------------
// resolveScope: CTM id -> provider sessions + durable source coverage.
// ---------------------------------------------------------------------------

S.test('resolveScope keeps hidden and resumed workers, excludes child threads, and reports unmapped workers', () => {
  const core = ptmpDir.buildCoreDb({
    ctmSessions: ['ctm-root', 'ctm-worker', 'ctm-hidden', 'ctm-resumed', 'ctm-orphan', 'ctm-unrelated'],
    agentSessions: [
      { session_id: 'claude-root-1', provider: 'claude', ctm_session_id: 'ctm-root', jsonl_path: '/r/claude-root-1.jsonl', file_size: 200, modified_at: EXPECTED_MODIFIED },
      { session_id: 'codex-root-1', provider: 'codex', ctm_session_id: 'ctm-root', jsonl_path: '/r/codex-root-1.jsonl', file_size: 50, modified_at: EXPECTED_MODIFIED },
      // A Codex CHILD thread: it has a parent, so it is not a root and is out of ACCOUNTING scope.
      { session_id: 'codex-child-1', provider: 'codex', ctm_session_id: 'ctm-root', parent: 'codex-root-1', jsonl_path: '/r/codex-child-1.jsonl', file_size: 10 },
      // A native subagent transcript: also not an accounting root, but a SOURCE in its own right.
      { session_id: 'claude-native-1', provider: 'claude', ctm_session_id: 'ctm-root', parent: 'claude-root-1', jsonl_path: '/r/claude-native-1.jsonl', file_size: 30 },
      // The delegated worker session's own Claude root.
      { session_id: 'claude-worker', provider: 'claude', ctm_session_id: 'ctm-worker', jsonl_path: '/r/claude-worker.jsonl', file_size: 5 },
      // A RETIRED (hidden) worker keeps its provider mapping: hiding a worker is a UI lifecycle
      // event, never an accounting one.
      { session_id: 'claude-hidden', provider: 'claude', ctm_session_id: 'ctm-hidden', jsonl_path: '/r/claude-hidden.jsonl', file_size: 70 },
      // A RESUMED worker keeps EVERY provider root mapping it ever had, not just the newest one.
      { session_id: 'claude-resumed-a', provider: 'claude', ctm_session_id: 'ctm-resumed', jsonl_path: '/r/claude-resumed-a.jsonl', file_size: 11 },
      { session_id: 'claude-resumed-b', provider: 'claude', ctm_session_id: 'ctm-resumed', jsonl_path: '/r/claude-resumed-b.jsonl', file_size: 12 },
      // A provider root the core db knows about but whose transcript path is unknown.
      { session_id: 'claude-nopath', provider: 'claude', ctm_session_id: 'ctm-root', jsonl_path: '', file_size: 0 },
      // A different CTM session that must never leak in.
      { session_id: 'claude-unrelated', provider: 'claude', ctm_session_id: 'ctm-unrelated', jsonl_path: '/r/unrelated.jsonl' },
    ],
    workerSessions: [
      { ctm_session_id: 'ctm-worker', parent_ctm_session_id: 'ctm-root' },
      // A CYCLE (ctm-root -> ctm-worker -> ctm-root): the walk must terminate.
      { ctm_session_id: 'ctm-root', parent_ctm_session_id: 'ctm-worker' },
      { ctm_session_id: 'ctm-hidden', parent_ctm_session_id: 'ctm-root', hidden_at: '2026-01-01T00:00:00Z' },
      { ctm_session_id: 'ctm-resumed', parent_ctm_session_id: 'ctm-root' },
      // A worker the core db records but which never mapped a provider session.
      { ctm_session_id: 'ctm-orphan', parent_ctm_session_id: 'ctm-root' },
      // A HIDDEN worker with no provider mapping: hidden never means "not part of the session".
      { ctm_session_id: 'ctm-hidden-orphan', parent_ctm_session_id: 'ctm-root', hidden_at: '2026-02-01T00:00:00Z' },
    ],
  });

  const scope = S.resolveScope(core, 'ctm-root');
  assert.deepEqual(scope.provider_sessions.map((row) => [row.session_id, row.provider, row.role]), [
    ['claude-nopath', 'claude', 'self'],
    ['claude-root-1', 'claude', 'self'],
    ['codex-root-1', 'codex', 'self'],
    ['claude-hidden', 'claude', 'delegated'],
    ['claude-resumed-a', 'claude', 'delegated'],
    ['claude-resumed-b', 'claude', 'delegated'],
    ['claude-worker', 'claude', 'delegated'],
  ]);
  // The delegation tree is walked deterministically (children ordered by ctm_session_id).
  assert.deepEqual(scope.delegated_ctm_sessions, ['ctm-hidden', 'ctm-hidden-orphan', 'ctm-orphan', 'ctm-resumed', 'ctm-worker']);
  const ids = scope.provider_sessions.map((row) => row.session_id);
  for (const excluded of ['codex-child-1', 'claude-native-1', 'claude-unrelated']) {
    assert.ok(!ids.includes(excluded), `${excluded} is out of the accounting scope`);
  }
  // Native transcripts are still SOURCES: expected files even though they are not roots. That
  // includes a Codex child thread's own rollout, whose calls are attributed to the root.
  assert.deepEqual(scope.native_sources.map((row) => [row.session_id, row.role, row.source_path]), [
    ['claude-native-1', 'native', '/r/claude-native-1.jsonl'],
    ['codex-child-1', 'native', '/r/codex-child-1.jsonl'],
  ]);
  // Missing coverage is EXPLICIT: neither an unmapped worker nor a pathless root reads as zero.
  assert.deepEqual(scope.missing_mappings, [
    { ctm_session_id: 'ctm-hidden-orphan', role: 'delegated', provider_session_id: null, reason: 'no_provider_mapping' },
    { ctm_session_id: 'ctm-orphan', role: 'delegated', provider_session_id: null, reason: 'no_provider_mapping' },
    { ctm_session_id: 'ctm-root', role: 'self', provider_session_id: 'claude-nopath', reason: 'no_source_path' },
  ]);
  assert.equal(scope.scope_truncated, false);
  assert.deepEqual(scope.truncation_reasons, []);
  // Every provider session carries its INTERNAL source identity (stripped by the public API).
  assert.deepEqual(
    scope.provider_sessions.find((row) => row.session_id === 'claude-root-1'),
    {
      session_id: 'claude-root-1',
      provider: 'claude',
      ctm_session_id: 'ctm-root',
      role: 'self',
      source_path: '/r/claude-root-1.jsonl',
      expected_size: 200,
      expected_modified_at: EXPECTED_MODIFIED,
      // The column's own "no compact bak" value (INTEGER DEFAULT 0), reported as stored.
      expected_compact_bak_size: 0,
    },
  );
});

S.test('resolveScope honours the legacy ctm_sessions.id join and degrades on a columnless core db', () => {
  // Legacy rows stored the CTM session id IN agent_session_id, matched through
  // `LEFT JOIN ctm_sessions c ON c.id = a.agent_session_id` (ctm_session_id NULL).
  const legacy = ptmpDir.buildCoreDb({
    ctmSessions: ['ctm-legacy'],
    agentSessions: [{ session_id: 'ctm-legacy', provider: 'claude', ctm_session_id: null }],
  });
  const legacyScope = S.resolveScope(legacy, 'ctm-legacy');
  assert.deepEqual(legacyScope.provider_sessions, [{
    session_id: 'ctm-legacy',
    provider: 'claude',
    ctm_session_id: 'ctm-legacy',
    role: 'self',
    // A row with no transcript path has no source metrics at all (never an invented 0/empty).
    source_path: null,
    expected_size: null,
    expected_modified_at: null,
    expected_compact_bak_size: null,
  }]);
  // This fixture DOES carry the source columns, so the reason is the honest one for a row the core
  // db knows but never gave a transcript path: not "the columns are missing".
  assert.deepEqual(legacyScope.missing_mappings, [{
    ctm_session_id: 'ctm-legacy', role: 'self', provider_session_id: 'ctm-legacy', reason: 'no_source_path',
  }]);

  // A core db predating the transcript-source columns says so, rather than reading as complete.
  const noSourceColumns = ptmpDir.buildCoreDb({
    ctmSessions: ['ctm-plain'],
    agentSessions: [{ session_id: 'claude-plain', provider: 'claude', ctm_session_id: 'ctm-plain' }],
    sourceColumns: false,
  });
  const plain = S.resolveScope(noSourceColumns, 'ctm-plain');
  assert.equal(plain.provider_sessions[0].source_path, null);
  assert.deepEqual(plain.missing_mappings.map((row) => row.reason), ['source_columns_missing']);
  assert.equal(plain.last_context, null);

  // A PARTIAL install (a path column, but no optional metric columns) still knows a real source:
  // the missing metrics read as UNKNOWN, never as "this row has no path" and never as 0.
  const partial = ptmpDir.buildCoreDb({
    ctmSessions: ['ctm-partial'],
    agentSessions: [{
      session_id: 'claude-partial', provider: 'claude', ctm_session_id: 'ctm-partial',
      jsonl_path: '/r/partial.jsonl',
    }],
    sourceColumns: ['jsonl_path'],
  });
  const partialScope = S.resolveScope(partial, 'ctm-partial');
  assert.deepEqual(partialScope.provider_sessions, [{
    session_id: 'claude-partial',
    provider: 'claude',
    ctm_session_id: 'ctm-partial',
    role: 'self',
    source_path: '/r/partial.jsonl',
    expected_size: null,
    expected_modified_at: null,
    expected_compact_bak_size: null,
  }]);
  assert.deepEqual(partialScope.missing_mappings, [], 'a known path is never reported as missing');
  assert.deepEqual(S.sourceHints(partialScope).map((hint) => [hint.session_id, hint.path]), [
    ['claude-partial', '/r/partial.jsonl'],
  ]);

  // A db without agent_sessions reads as empty rather than throwing.
  const bare = new Database(path.join(ptmpDir.tmpDir('usage-ledger-read-bare-'), 'task-manager.db'));
  S.CORE_DBS.push(bare);
  bare.exec('CREATE TABLE unrelated (id TEXT)');
  assert.deepEqual(S.resolveScope(bare, 'ctm-root'), {
    provider_sessions: [], native_sources: [], delegated_ctm_sessions: [], workers: [], missing_mappings: [],
    scope_truncated: false, truncation_reasons: [], last_context: null,
  });
  // An empty/blank CTM id never resolves to anything.
  assert.deepEqual(S.resolveScope(legacy, '   ').provider_sessions, []);
});

S.test('resolveScope records each worker generation window from its own runtime and never guesses one', () => {
  const GEN_1_ENDS = '2026-10-17T03:41:19.207Z';
  const GEN_2_ENDS = '2026-10-17T03:45:35.860Z';
  const core = ptmpDir.buildCoreDb({
    ctmSessions: ['ctm-root', 'ctm-gen1', 'ctm-gen3', 'ctm-noruntime'],
    agentSessions: [
      { session_id: 'claude-root', provider: 'claude', ctm_session_id: 'ctm-root', jsonl_path: '/r/root.jsonl' },
      { session_id: 'claude-gen1', provider: 'claude', ctm_session_id: 'ctm-gen1', jsonl_path: '/r/gen1.jsonl' },
      { session_id: 'claude-gen3', provider: 'claude', ctm_session_id: 'ctm-gen3', jsonl_path: '/r/gen3.jsonl' },
      { session_id: 'claude-noruntime', provider: 'claude', ctm_session_id: 'ctm-noruntime', jsonl_path: '/r/noruntime.jsonl' },
    ],
    workerSessions: [
      // Generation 1: there is no earlier generation to bound, so `[]` is an EXACT window -- the
      // runtime record (even an unparseable one) is irrelevant.
      { ctm_session_id: 'ctm-gen1', parent_ctm_session_id: 'ctm-root', generation: 1, runtime_json: 'not json at all' },
      // Generation 3 with its two finished generations recorded: index g-1 is the end of generation g.
      { ctm_session_id: 'ctm-gen3', parent_ctm_session_id: 'ctm-root', generation: 3, runtime_json: JSON.stringify({ generations: [{ generation: 1, terminalAt: GEN_1_ENDS }, { generation: 2, terminalAt: GEN_2_ENDS }] }) },
      // A resumed worker whose runtime record is missing: the window is UNUSABLE, not empty.
      { ctm_session_id: 'ctm-noruntime', parent_ctm_session_id: 'ctm-root', generation: 2, runtime_json: '' },
    ],
    workerRuntime: true,
  });
  const scope = S.resolveScope(core, 'ctm-root');
  // Adds the worker's PARENT CTM id to every worker row: the launch-time fallback may only charge
  // a worker to the scope root's own turns, so a nested worker has to be distinguishable by the read
  // model itself (its launch was made by another worker, never by a lead turn).
  assert.deepEqual(scope.workers.map((w) => w.parent_ctm_session_id), ['ctm-root', 'ctm-root', 'ctm-root']);
  assert.deepEqual(scope.workers.map(({ launches: _launches, parent_ctm_session_id: _parent, ...worker }) => worker), [
    { ctm_session_id: 'ctm-gen1', generation: 1, generation_ends_ms: [] },
    { ctm_session_id: 'ctm-gen3', generation: 3, generation_ends_ms: [Date.parse(GEN_1_ENDS), Date.parse(GEN_2_ENDS)] },
    { ctm_session_id: 'ctm-noruntime', generation: 2, generation_ends_ms: null },
  ]);
  // Adds a `launches` list to every worker (asserted in full by the test below). This
  // core db has no launch columns at all, so each worker still NAMES generation 1 -- nothing else it
  // could be -- while its instant, call id and argument stay unknown rather than invented.
  assert.deepEqual(scope.workers.map((w) => w.launches), [
    [{ generation: 1, at_ms: null, caller_tool_use_id: null, arg_key: null }],
    [{ generation: 1, at_ms: null, caller_tool_use_id: null, arg_key: null }],
    [{ generation: 1, at_ms: null, caller_tool_use_id: null, arg_key: null }],
  ]);
  // A resume MOVES the window even when the membership does not: the fingerprint must follow, or a
  // reader holding an older revision would never be told the ownership basis changed.
  assert.notEqual(
    S.scopeFingerprint({ workers: [{ ctm_session_id: 'w', generation: 2, generation_ends_ms: [1000] }] }),
    S.scopeFingerprint({ workers: [{ ctm_session_id: 'w', generation: 3, generation_ends_ms: [1000, 2000] }] }),
  );

  // A core db without the runtime columns cannot claim a window at all: unknown, never generation 1.
  const older = ptmpDir.buildCoreDb({
    ctmSessions: ['ctm-root', 'ctm-worker'],
    agentSessions: [{ session_id: 'claude-root', provider: 'claude', ctm_session_id: 'ctm-root' }],
    workerSessions: [{ ctm_session_id: 'ctm-worker', parent_ctm_session_id: 'ctm-root' }],
  });
  assert.deepEqual(S.resolveScope(older, 'ctm-root').workers, [
    { ctm_session_id: 'ctm-worker', parent_ctm_session_id: 'ctm-root', generation: null, generation_ends_ms: null,
      launches: [{ generation: 1, at_ms: null, caller_tool_use_id: null, arg_key: null }] },
  ]);
});

S.test('resolveScope reports the newest timestamped self root as last_context and never sums it', () => {
  const core = ptmpDir.buildCoreDb({
    ctmSessions: ['ctm-root', 'ctm-worker'],
    agentSessions: [
      { session_id: 'claude-old', provider: 'claude', ctm_session_id: 'ctm-root', tokens_ctx: 100, tokens_window: 200000, tokens_exact: 1, tokens_updated_at: '2026-10-14T10:00:00Z' },
      { session_id: 'claude-new', provider: 'claude', ctm_session_id: 'ctm-root', tokens_ctx: 400, tokens_window: 200000, tokens_exact: 0, tokens_updated_at: '2026-10-15T13:44:33Z' },
      // A delegated worker's snapshot is NOT the session's own context observation.
      { session_id: 'claude-worker', provider: 'claude', ctm_session_id: 'ctm-worker', tokens_ctx: 999, tokens_window: 999, tokens_exact: 1, tokens_updated_at: '2026-10-16T00:00:00Z' },
      // A root whose token fields were never written is not an observation at all.
      { session_id: 'claude-empty', provider: 'claude', ctm_session_id: 'ctm-root', tokens_ctx: null, tokens_updated_at: '' },
    ],
    workerSessions: [{ ctm_session_id: 'ctm-worker', parent_ctm_session_id: 'ctm-root' }],
  });
  const scope = S.resolveScope(core, 'ctm-root');
  assert.deepEqual(scope.last_context, {
    provider_session_id: 'claude-new',
    provider: 'claude',
    tokens_ctx: 400,
    tokens_window: 200000,
    tokens_exact: false,
    observed_at: '2026-10-15T13:44:33Z',
  });
  // The snapshot is a SEPARATE observation, not a field of the provider-session projection: no
  // provider session carries a token column, so nothing can quietly sum context with processed use
  // (or re-derive a model from it).
  for (const row of scope.provider_sessions) {
    for (const field of ['tokens_ctx', 'tokens_window', 'tokens_exact', 'tokens_updated_at', 'model_selected', 'model']) {
      assert.ok(!Object.hasOwn(row, field), `${row.session_id} must not project ${field}`);
    }
  }
  // No self root carried a snapshot -> unknown, not zero.
  const none = ptmpDir.buildCoreDb({
    ctmSessions: ['ctm-none'],
    agentSessions: [{ session_id: 'claude-none', provider: 'claude', ctm_session_id: 'ctm-none' }],
  });
  assert.equal(S.resolveScope(none, 'ctm-none').last_context, null);
});

S.test('resolveScope membership comes from ids and the parent graph alone: a renamed worker changes no cost', () => {
  const core = ptmpDir.buildCoreDb({
    ctmSessions: ['ctm-root', 'ctm-worker'],
    agentSessions: [
      { session_id: 'claude-root-1', provider: 'claude', ctm_session_id: 'ctm-root', jsonl_path: '/r/root.jsonl', file_size: 10 },
      { session_id: 'claude-worker', provider: 'claude', ctm_session_id: 'ctm-worker', jsonl_path: '/r/worker.jsonl', file_size: 11 },
    ],
    workerSessions: [{
      ctm_session_id: 'ctm-worker', parent_ctm_session_id: 'ctm-root',
      model: 'deepseek-v4', route_alias: 'deepseek', terminal_at: '2026-10-14T00:00:00Z',
    }],
  });
  const before = S.resolveScope(core, 'ctm-root');
  // A rename / model relabel / retirement stamp is a DISPLAY change: the accounting membership is
  // the ids and the parent graph, never a name, a model label or a creation time.
  core.prepare("UPDATE worker_sessions SET model = 'glm-5-3', route_alias = 'glm', terminal_at = '2026-10-15T00:00:00Z', hidden_at = '2026-10-15T00:00:01Z'").run();
  const after = S.resolveScope(core, 'ctm-root');
  assert.deepEqual(after.provider_sessions, before.provider_sessions);
  assert.deepEqual(after.delegated_ctm_sessions, ['ctm-worker']);
  assert.deepEqual(after.missing_mappings, []);
  assert.deepEqual(S.sourceHints(after), [
    { provider: 'claude', session_id: 'claude-root-1', ctm_session_id: 'ctm-root', role: 'self', path: '/r/root.jsonl', expected_size: 10, expected_modified_at: null },
    { provider: 'claude', session_id: 'claude-worker', ctm_session_id: 'ctm-worker', role: 'delegated', path: '/r/worker.jsonl', expected_size: 11, expected_modified_at: null },
  ]);
});

S.test('sourceHints dedupes by path and orders deterministically, keeping absolute paths internal', () => {
  const scope = {
    provider_sessions: [
      { session_id: 'b', provider: 'claude', ctm_session_id: 'ctm', role: 'self', source_path: '/r/b.jsonl', expected_size: 2, expected_modified_at: null },
      { session_id: 'a', provider: 'claude', ctm_session_id: 'ctm', role: 'self', source_path: '/r/a.jsonl', expected_size: 1, expected_modified_at: '2026-10-15T00:00:00Z' },
      { session_id: 'c', provider: 'claude', ctm_session_id: 'ctm', role: 'self', source_path: null, expected_size: null, expected_modified_at: null },
    ],
    native_sources: [
      // The same path as a root: one file is one hint, whatever mapped to it.
      { session_id: 'b', provider: 'claude', ctm_session_id: 'ctm', role: 'native', source_path: '/r/b.jsonl', expected_size: 2, expected_modified_at: null },
      { session_id: 'a-native', provider: 'claude', ctm_session_id: 'ctm', role: 'native', source_path: '/r/a-native.jsonl', expected_size: 3, expected_modified_at: null },
    ],
  };
  assert.deepEqual(S.sourceHints(scope), [
    { provider: 'claude', session_id: 'a', ctm_session_id: 'ctm', role: 'self', path: '/r/a.jsonl', expected_size: 1, expected_modified_at: '2026-10-15T00:00:00Z' },
    { provider: 'claude', session_id: 'a-native', ctm_session_id: 'ctm', role: 'native', path: '/r/a-native.jsonl', expected_size: 3, expected_modified_at: null },
    { provider: 'claude', session_id: 'b', ctm_session_id: 'ctm', role: 'self', path: '/r/b.jsonl', expected_size: 2, expected_modified_at: null },
  ]);
  assert.deepEqual(S.sourceHints({}), []);
});

S.test('readLedgerSession reports coverage, totals, rollup, prompts, agents and reported rows for a resolved scope', () => {
  const core = ptmpDir.scopedCoreDb();
  const store = ptmpDir.buildScopedLedger();
  // A stale checkpoint: the file was read by parser 1, so it is not current under parser 3.
  store.upsertBatch({
    file: S.file({ source_path: '/r/stale.jsonl', session_id: 'claude-stale' }),
    checkpoint: { read_offset: 12, size_seen: 12, status: 'current', parser_version: 1, mtime_ms: S.OBSERVED_MTIME_MS },
  });

  const scope = S.resolveScope(core, 'ctm-root');
  const model = S.readLedgerSession(store.db, scope);

  // Coverage: 5 files -- 4 read to their last observed byte (one of them by an OLDER parser, so
  // it is stale below) and 1 in error. The retained counters keep their original status-based
  // meaning; the classification lives in stale_sources / missing_sources / complete.
  assert.equal(model.coverage.files_total, 5);
  assert.equal(model.coverage.files_current, 4);
  assert.equal(model.coverage.files_error, 1);
  assert.equal(model.coverage.bytes_total, 200 + 50 + 5 + 30 + 12);
  assert.equal(model.coverage.bytes_read, 200 + 10 + 5 + 30 + 12);
  assert.equal(model.coverage.skipped_lines, 1);

  // Expected vs discovered: an expected source that never reached the ledger is MISSING, and a
  // source read by an older parser is STALE.
  assert.equal(model.coverage.expected_source_count, 6);
  assert.equal(model.coverage.discovered_source_count, 5);
  assert.deepEqual(model.coverage.missing_sources.map((row) => row.path), ['/r/never.jsonl']);
  assert.deepEqual(model.coverage.stale_sources.map((row) => [row.path, row.reason]), [['/r/stale.jsonl', 'parser_version_mismatch']]);
  assert.deepEqual(model.coverage.unknown_sources, []);
  assert.equal(model.coverage.complete, false, 'a missing, stale or failed source is never complete');
  assert.deepEqual(model.coverage.unverified, ['hidden_sdk_requests']);
  assert.equal(typeof model.coverage.last_observed_at, 'string');
  assert.ok(Number.isFinite(Date.parse(model.coverage.last_observed_at)), 'last_observed_at is a real observation time');
  assert.deepEqual(
    model.coverage.expected_sources.map((row) => row.role).sort(),
    ['delegated', 'delegated', 'native', 'self', 'self', 'self'],
  );
  // The native transcript is discovered even though it is not an accounting root, and the union
  // of expected + discovered carries each path exactly once.
  assert.equal(model.coverage.discovered_sources.filter((row) => row.path === '/r/native-1.jsonl').length, 1);
  const unionPaths = [...new Set([...model.coverage.expected_sources, ...model.coverage.discovered_sources]
    .map((row) => row.path))].sort();
  assert.deepEqual(unionPaths, [
    '/r/claude-root-1.jsonl', '/r/claude-worker.jsonl', '/r/codex-root-1.jsonl',
    '/r/native-1.jsonl', '/r/never.jsonl', '/r/stale.jsonl',
  ]);
  // A path in BOTH sides is one entry per list, never a duplicated row inside one list.
  for (const list of [model.coverage.expected_sources, model.coverage.discovered_sources]) {
    assert.equal(new Set(list.map((row) => row.path)).size, list.length);
  }

  // Totals aggregate EVERY scoped call, independently of the display rollup.
  assert.deepEqual(model.totals, {
    calls: 7,
    input: 10 + 20 + 30 + 40 + 50 + 7 + 1,
    output: 5 + 8 + 9 + 11 + 12 + 3 + 1,
    output_lower_bound: 7,
    cache_read: 0,
    cache_write_5m: 0,
    cache_write_1h: 0,
    reasoning: 0,
    cost_micros: 100 + 200 + 300 + 400 + 500 + 70 + 10,
    unpriced_calls: 0,
    first_ts: 110,
    last_ts: 400,
    by: 'calls',
  });
  // The ledger's changed-fact counter is read in the same transaction as the totals.
  assert.ok(Number.isInteger(model.revision) && model.revision >= 1);
  assert.equal(model.availability.call_identity, true);
  assert.equal(model.availability.revision, true);
  assert.equal(model.availability.prompt_metadata, true);

  // Prompts: newest first.
  assert.deepEqual(model.prompts.map((row) => [row.session_id, row.prompt_id, row.preview]), [
    ['claude-root-1', 'p2', 'second question'],
    ['claude-root-1', 'p1', 'first question'],
  ]);
  assert.equal(model.prompts_truncated, false);

  // The subagent's spawn prompt is resolved through usage_spawns.
  assert.equal(model.agents.length, 1);
  assert.equal(model.agents[0].agent_id, 'agent-x');
  assert.equal(model.agents[0].spawn_prompt_id, 'p2');

  // reported: the per-session report card, with model_usage_json parsed.
  assert.deepEqual(model.reported, [{
    session_id: 'claude-root-1', total_cost_usd: 1.25,
    model_usage: { 'claude-opus-4-6': { inputTokens: 150, outputTokens: 45 } },
    model_usage_truncated: false,
  }]);

  // The single tariff that priced the scope's calls.
  assert.equal(model.price_version, 'v1');
  assert.equal(model.rollup_truncated, false);

  // The subagent's two calls both roll up under the SPAWNING prompt (prompt 2), even
  // though one carried prompt_id NULL: the rollup's spawn join supplies it.
  const subagentRollup = model.rollup.filter((row) => row.agent_id === 'agent-x');
  assert.equal(subagentRollup.length, 1, 'one rollup row per (session, prompt, agent, model)');
  assert.equal(subagentRollup[0].prompt_id, 'p2');
  assert.equal(subagentRollup[0].calls, 2, 'both subagent calls are attributed to prompt 2');
  assert.equal(subagentRollup[0].input, 90);

  // Rollup sums equal the raw usage_calls sums per (session, model).
  const rollupSums = store.db.prepare(`
    SELECT session_id, model, sum(calls) AS calls, sum(input) AS input, sum(output) AS output,
           sum(cache_read) AS cache_read, sum(cache_write_5m) AS cache_write_5m,
           sum(cache_write_1h) AS cache_write_1h, sum(reasoning) AS reasoning
      FROM usage_rollup GROUP BY session_id, model ORDER BY session_id, model`).all();
  const callSums = store.db.prepare(`
    SELECT session_id, model, count(*) AS calls, sum(input) AS input, sum(output) AS output,
           sum(cache_read) AS cache_read, sum(cache_write_5m) AS cache_write_5m,
           sum(cache_write_1h) AS cache_write_1h, sum(reasoning) AS reasoning
      FROM usage_calls GROUP BY session_id, model ORDER BY session_id, model`).all();
  assert.deepEqual(rollupSums, callSums);
});

S.test('readLedgerSession classifies pending, parser, size, mtime and unknown-timestamp sources honestly', () => {
  const store = ptmpDir.openLedger('usage-ledger-read-coverage-');
  const rows = [
    // Never read to the end of the file.
    ['/r/pending.jsonl', 'pending', 100, 40, S.PARSER_CURRENT, S.OBSERVED_MTIME_MS],
    // Read by an older parser.
    ['/r/old-parser.jsonl', 'current', 100, 100, S.PARSER_CURRENT - 1, S.OBSERVED_MTIME_MS],
    // The core db saw a LARGER file than the ledger consumed.
    ['/r/bigger.jsonl', 'current', 100, 100, S.PARSER_CURRENT, S.OBSERVED_MTIME_MS],
    // The core db saw a NEWER mtime than the ledger's checkpoint.
    ['/r/newer.jsonl', 'current', 100, 100, S.PARSER_CURRENT, S.OLDER_MTIME_MS],
    // A Claude compact pair: `file_size` is live + bak, and the ledger holds the live file only.
    ['/r/compact.jsonl', 'current', 150, 150, S.PARSER_CURRENT, S.OBSERVED_MTIME_MS],
    // Nothing about this file carries a timestamp.
    ['/r/notimestamp.jsonl', 'current', 10, 10, S.PARSER_CURRENT, 0],
    // Fully caught up.
    ['/r/current.jsonl', 'current', 42, 42, S.PARSER_CURRENT, S.OBSERVED_MTIME_MS],
  ];
  for (const [sourcePath, status, sizeSeen, readOffset, parserVersion, mtimeMs] of rows) {
    store.upsertBatch({
      file: S.file({ source_path: sourcePath, session_id: 'cov-1' }),
      checkpoint: { read_offset: readOffset, size_seen: sizeSeen, status, parser_version: parserVersion, mtime_ms: mtimeMs },
    });
  }
  // One session id: the coverage lists below are the CLASSIFICATION under test, not a scope walk.
  const expected = (sourcePath, expectedSize, expectedModifiedAt, compactBakSize = null) => ({
    session_id: 'cov-1', provider: 'claude', ctm_session_id: 'ctm-cov', role: 'self',
    source_path: sourcePath, expected_size: expectedSize, expected_modified_at: expectedModifiedAt,
    expected_compact_bak_size: compactBakSize,
  });
  const scope = {
    provider_sessions: [
      expected('/r/pending.jsonl', 100, EXPECTED_MODIFIED),
      expected('/r/old-parser.jsonl', 100, EXPECTED_MODIFIED),
      expected('/r/bigger.jsonl', 500, EXPECTED_MODIFIED),
      expected('/r/newer.jsonl', 100, '2026-10-16T00:00:00Z'),
    ],
    native_sources: [
      expected('/r/compact.jsonl', 300, EXPECTED_MODIFIED, 150),
      expected('/r/notimestamp.jsonl', 10, null),
      expected('/r/current.jsonl', 42, '2026-10-15T13:00:00Z'),
    ],
  };
  const model = S.readLedgerSession(store.db, scope);
  const byPath = new Map(model.coverage.discovered_sources.map((row) => [row.path, row]));
  assert.equal(byPath.get('/r/pending.jsonl').status, 'stale');
  assert.equal(byPath.get('/r/pending.jsonl').reason, 'pending');
  assert.equal(byPath.get('/r/old-parser.jsonl').reason, 'parser_version_mismatch');
  assert.equal(byPath.get('/r/bigger.jsonl').reason, 'size_behind');
  assert.equal(byPath.get('/r/newer.jsonl').reason, 'modified_after');
  assert.equal(byPath.get('/r/compact.jsonl').status, 'current', 'a compact pair is not stale just because file_size includes the bak');
  assert.equal(byPath.get('/r/notimestamp.jsonl').status, 'unknown');
  assert.equal(byPath.get('/r/notimestamp.jsonl').reason, 'no_known_timestamp');
  assert.equal(byPath.get('/r/current.jsonl').status, 'current');
  assert.deepEqual(model.coverage.stale_sources.map((row) => row.path).sort(), [
    '/r/bigger.jsonl', '/r/newer.jsonl', '/r/old-parser.jsonl', '/r/pending.jsonl',
  ]);
  assert.deepEqual(model.coverage.unknown_sources.map((row) => row.path), ['/r/notimestamp.jsonl']);
  assert.deepEqual(model.coverage.missing_sources, []);
  assert.equal(model.coverage.expected_source_count, 7);
  assert.equal(model.coverage.complete, false, 'a stale or unknown source is never complete');
  // A scope with nothing expected at all can never be complete either (0/0 proves nothing).
  const nothing = S.readLedgerSession(store.db, { provider_sessions: [{ session_id: 'cov-none', role: 'self' }] });
  assert.equal(nothing.coverage.files_total, 0);
  assert.equal(nothing.coverage.complete, false);
});

S.test('readLedgerSession aliases join ONLY the page prompts, dedupe copied UUIDs, and report their bounds', () => {
  const store = ptmpDir.openLedger('usage-ledger-read-alias-bound-');
  // 2,100 prompts so the page (newest 2,000) excludes the oldest 100 -- where the old aliases live.
  const prompts = [];
  for (let i = 0; i < 2100; i += 1) {
    prompts.push({ session_id: 'alias-1', prompt_id: `p${String(i).padStart(4, '0')}`, ts: 1000 + i, preview: 'q' });
  }
  const pagePrompt = 'p2099';
  const outsidePrompt = 'p0000';
  const copiedDigest = 'digest-copied';
  // File A writes the copied digest once; file B re-delivers it (a rewritten row) plus 31 more.
  const otherDigests = Array.from({ length: 31 }, (_, i) => `digest-extra-${String(i).padStart(2, '0')}`);
  store.upsertBatch({
    file: S.file({ source_path: '/r/alias-a.jsonl', session_id: 'alias-1' }),
    prompts,
    aliases: [{ session_id: 'alias-1', prompt_id: pagePrompt, provider_message_digest: copiedDigest }],
  });
  const aliases = [
    { session_id: 'alias-1', prompt_id: pagePrompt, provider_message_digest: copiedDigest },
    ...otherDigests.map((digest) => ({ session_id: 'alias-1', prompt_id: pagePrompt, provider_message_digest: digest })),
    // An OLD prompt outside the page carries more aliases than any page prompt may keep.
    ...Array.from({ length: 40 }, (_, i) => ({
      session_id: 'alias-1', prompt_id: outsidePrompt, provider_message_digest: `old-${String(i).padStart(2, '0')}`,
    })),
  ];
  store.upsertBatch({
    file: S.file({ source_path: '/r/alias-b.jsonl', session_id: 'alias-1' }),
    aliases,
  });

  const model = S.readLedgerSession(store.db, { provider_sessions: [{ session_id: 'alias-1', role: 'self' }] });
  const inPage = model.prompts.find((prompt) => prompt.prompt_id === pagePrompt);
  assert.ok(inPage, 'the page holds the newest 2,000 prompts');
  // 32 DISTINCT digests (31 extras + 1 copied): the re-delivered copy is one identity, so the list
  // is complete, not falsely truncated.
  assert.equal(inPage.aliases.length, 32);
  assert.equal(inPage.aliases_truncated, false, 'a copied UUID must not consume the per-prompt budget');
  assert.equal(inPage.aliases.filter((digest) => digest === copiedDigest).length, 1);
  // The 40 aliases of a prompt OUTSIDE the page are never joined at all.
  assert.equal(model.prompts.some((prompt) => prompt.prompt_id === outsidePrompt), false);
  assert.equal(model.alias_rows, 32, 'only the page prompts aliases are materialized');
  assert.equal(model.aliases_truncated, false);
  assert.equal(model.alias_rows_limit, 8000);

  // A page prompt with MORE than 32 distinct digests is truncated, per prompt and on the page.
  const store2 = ptmpDir.openLedger('usage-ledger-read-alias-over-');
  store2.upsertBatch({
    file: S.file({ source_path: '/r/over.jsonl', session_id: 'over-1' }),
    prompts: [{ session_id: 'over-1', prompt_id: 'p1', ts: 1, preview: 'q' }],
    aliases: Array.from({ length: 33 }, (_, i) => ({
      session_id: 'over-1', prompt_id: 'p1', provider_message_digest: `over-${String(i).padStart(2, '0')}`,
    })),
  });
  const over = S.readLedgerSession(store2.db, { provider_sessions: [{ session_id: 'over-1', role: 'self' }] });
  assert.equal(over.prompts[0].aliases.length, 32);
  assert.equal(over.prompts[0].aliases_truncated, true);
  assert.equal(over.aliases_truncated, true);
});

S.test('readLedgerSession exposes prompt provenance, kind, bounded text and every exact alias', () => {
  const store = ptmpDir.openLedger('usage-ledger-read-prompts-');
  const aliases = [];
  for (let i = 0; i < 35; i += 1) {
    aliases.push({ session_id: 'prov-p', prompt_id: 'p1', provider_message_digest: `digest-${String(i).padStart(2, '0')}` });
  }
  aliases.push({ session_id: 'prov-p', prompt_id: 'p2', provider_message_digest: 'digest-p2-a' });
  aliases.push({ session_id: 'prov-p', prompt_id: 'p2', provider_message_digest: 'digest-p2-b' });
  store.upsertBatch({
    file: S.file({ source_path: '/r/prompts.jsonl', session_id: 'prov-p' }),
    prompts: [
      { session_id: 'prov-p', prompt_id: 'p1', ts: 100, preview: 'hello', provider_message_digest: 'digest-p1', native_turn_id: 'native-p1', kind: 'human', text: 'hello', text_truncated: 0 },
      { session_id: 'prov-p', prompt_id: 'p2', ts: 200, preview: 'long...', provider_message_digest: 'digest-p2', kind: 'command', text: '/clear', text_truncated: 1 },
    ],
    aliases,
  });

  const model = S.readLedgerSession(store.db, { provider_sessions: [{ session_id: 'prov-p', role: 'self' }] });
  const p2 = model.prompts.find((row) => row.prompt_id === 'p2');
  const p1 = model.prompts.find((row) => row.prompt_id === 'p1');
  // A /clear boundary is a COMMAND, not a human task, and its bounded text says so.
  assert.equal(p2.kind, 'command');
  assert.equal(p2.provider_message_digest, 'digest-p2');
  assert.equal(p2.text, '/clear');
  assert.equal(p2.text_truncated, true);
  assert.deepEqual(p2.aliases, ['digest-p2-a', 'digest-p2-b']);
  assert.equal(p2.aliases_truncated, false);
  assert.equal(p1.kind, 'human');
  assert.equal(p1.text, 'hello');
  assert.equal(p1.provider_message_digest, 'digest-p1');
  // The native turn id is its own projected fact, absent (null) when the row carries none.
  assert.equal(p1.native_turn_id, 'native-p1');
  assert.equal(p2.native_turn_id, null);
  // 35 source identities, 32 kept: the payload is bounded and the bound is EXPLICIT.
  assert.equal(p1.aliases.length, 32);
  assert.equal(p1.aliases_truncated, true);
  assert.equal(model.aliases_truncated, true);
  assert.equal(model.availability.prompt_metadata, true);
  assert.equal(model.availability.prompt_aliases, true);
});