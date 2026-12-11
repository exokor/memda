'use strict';

// Heartbeat `latestContextTruth` sync DB reads per changed session. Before this fix,
// `_runLiveStatusHeartbeat`'s memo-miss path called `_sessionTokenSummary` on main, which
// unconditionally ran `runtimeContextTruth.latestContextTruth(dbModule, sessionId)` — a
// synchronous DB read — per changed session per 3s tick. Fix: batch every heartbeat-eligible
// session's context truth into ONE read-pool op (`latestContextTruthBatch`) per tick; a
// heartbeatBatch caller of `_tokenSummaryFromRuntimeTruth` NEVER falls back to the sync DB
// read.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createReadPoolClient } = require('../lib/read-pool-client');
const runtimeContextTruth = require('../lib/runtime-context-truth');
const tempDb = require('../tests/helpers/temp-db');

let tmpDir = '';
let db = null;

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r4-2-'));
  db = freshDb(tmpDir);
  tempDb.cloneDb(tmpDir, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmpDir), 'test DB must stay under the temp root');
});

after(() => {
  try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db')];
  delete process.env.CTM_DATA_DIR;
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});

test('worker op latestContextTruthBatch is byte-identical to the synchronous per-session latestContextTruth', async () => {
  db.appendRuntimeEvent({
    ctmSessionId: 'sess-token',
    type: 'context_token_usage',
    adapter: 'claude',
    payload: runtimeContextTruth.buildRuntimeTokenUsagePayload({
      totalTokens: 1234,
      contextTokens: 900,
      contextWindow: 200000,
      exact: true,
      provider: 'claude',
      model: 'claude-sonnet-4',
    }),
  });

  const expected = runtimeContextTruth.latestContextTruth(db, 'sess-token');
  assert.ok(expected, 'sanity: the synchronous path finds the event we just inserted');

  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 0 });
  try {
    await pool.start();
    const res = await pool.request('latestContextTruthBatch', { dbPath: db.getDbPath(), ids: ['sess-token', 'sess-missing'] });
    assert.deepEqual(res.results['sess-token'], expected, 'batched result matches the synchronous per-session result exactly');
    assert.equal(res.results['sess-missing'], null, 'a session with no runtime events resolves to null, not omitted');
  } finally {
    await pool.close();
  }
});

test('a compact-boundary event beats a stale token-usage event, same as the synchronous path', async () => {
  db.appendRuntimeEvent({
    ctmSessionId: 'sess-compact',
    type: 'context_token_usage',
    adapter: 'claude',
    createdAtMs: 1000,
    payload: runtimeContextTruth.buildRuntimeTokenUsagePayload({ totalTokens: 500, contextTokens: 400, contextWindow: 200000, exact: true }),
  });
  db.appendRuntimeEvent({
    ctmSessionId: 'sess-compact',
    type: 'context_compacted',
    adapter: 'claude',
    createdAtMs: 2000,
    payload: runtimeContextTruth.buildCompactBoundaryPayload({
      trigger: 'manual', preTokens: 900, postTokens: 50, contextWindow: 200000, source: 'test',
    }),
  });

  const expected = runtimeContextTruth.latestContextTruth(db, 'sess-compact');
  assert.ok(expected && expected.compacted, 'sanity: the newer compact event wins over the older token event');

  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 0 });
  try {
    await pool.start();
    const res = await pool.request('latestContextTruthBatch', { dbPath: db.getDbPath(), ids: ['sess-compact'] });
    assert.deepEqual(res.results['sess-compact'], expected);
  } finally {
    await pool.close();
  }
});

test('empty ids list never opens a query, empty ctm_runtime_events table returns nulls', async () => {
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 0 });
  try {
    await pool.start();
    const res1 = await pool.request('latestContextTruthBatch', { dbPath: db.getDbPath(), ids: [] });
    assert.deepEqual(res1.results, {});
    const res2 = await pool.request('latestContextTruthBatch', { dbPath: db.getDbPath(), ids: ['nobody-home'] });
    assert.equal(res2.results['nobody-home'], null);
  } finally {
    await pool.close();
  }
});

function extractServerBlock(startMarker, endMarker) {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test('source guard: _tokenSummaryFromRuntimeTruth short-circuits heartbeatBatch callers BEFORE the sync DB call', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const fnStart = source.indexOf('function _tokenSummaryFromRuntimeTruth(s, opts = {}) {');
  assert.notEqual(fnStart, -1);
  const fnBody = source.slice(fnStart, source.indexOf('\n}', fnStart));
  const batchIdx = fnBody.indexOf('opts.heartbeatBatch');
  const syncCallIdx = fnBody.indexOf('runtimeContextTruth.latestContextTruth(dbModule, sessionId)');
  assert.ok(batchIdx !== -1 && syncCallIdx !== -1, 'both the heartbeatBatch check and the sync call must exist');
  assert.ok(batchIdx < syncCallIdx, 'the heartbeatBatch short-circuit must appear (and thus return) before the synchronous DB call');
});

test('source guard: both _heartbeatTokenSummaryMemoized call sites pass heartbeatBatch: true', () => {
  const block = extractServerBlock(
    'function _heartbeatTokenSummaryMemoized(s, agentType, jsonlPath) {',
    '\nfunction _heartbeatProjection(',
  );
  const matches = block.match(/heartbeatBatch:\s*true/g) || [];
  assert.equal(matches.length, 2, 'memda branch and claude/codex branch must both opt into heartbeatBatch');
});

test('source guard: the heartbeat tick runs the batch fetch before building per-session payloads', () => {
  const block = extractServerBlock(
    'function _runLiveStatusHeartbeat() {',
    "\n_perfTracker.namedInterval('timer:live-status-heartbeat', _runLiveStatusHeartbeat, 3000);",
  );
  const batchIdx = block.indexOf('_refreshHeartbeatRuntimeTruthBatch(snapshot, now)');
  const sliceIdx = block.indexOf('buildSlicedPayloads(');
  assert.ok(batchIdx !== -1 && sliceIdx !== -1);
  assert.ok(batchIdx < sliceIdx, 'the batch truth fetch must run before per-session payload building consumes it');
});

function buildBatchSandbox() {
  // Include the REAL shared memo-key builder (_heartbeatTokenMemoKey) alongside the batch block,
  // so the exclusion check under test runs the exact production key construction.
  const builderBlock = extractServerBlock(
    '// SINGLE builder for the claude/codex heartbeat token memo key.',
    'async function _refreshHeartbeatTokenFileInfo(snapshot) {',
  );
  const block = builderBlock + extractServerBlock(
    'async function _latestContextTruthBatchOffThread(ids) {',
    'function _heartbeatTokenSummaryMemoized(s, agentType, jsonlPath) {',
  );
  const sandbox = {
    process: { env: {} },
    // token-truth-stale plumbing referenced by the sliced server regions (no-ops here).
    runtimeContextTruth: require('../lib/runtime-context-truth'),
    recordSessionDiagnostic: () => {},
    _markTokenNoRecordReason: (s, reason) => { if (s) s._tokenNoRecordReason = reason; },
    indexModel: { _markTokenNoRecordReason: (s, reason) => { if (s) s._tokenNoRecordReason = reason; } },
    heartbeatToken: { _decorateTokenStale: (s, summary) => summary },
    _tokenStaleFlags: require('../lib/env-flags').createEnvFlags({ env: {}, warn: () => {} }),
    Number,
    Math,
    Map,
    Set,
    Object,
    Promise,
    String,
    console,
    createReadPoolBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }), _runtimeTruthBatchBreaker: { isOpen: () => false, recordSuccess() {}, recordFailure() {} },
    _offthreadRead: null, // set per-test
    dbModule: { getDbPath: () => '/tmp/fake.db' },
    _shapeRuntimeContextTruth: (t) => (t ? { ...t, shaped: true } : null),
    // Not part of the extracted block; shims matching the real shapes the batch fetcher uses.
    _heartbeatAgentType: (s) => s.agentType || 'claude',
    _heartbeatTokenPath: (s) => String(s.jsonlPath || ''),
    _heartbeatTokenFileInfo: new Map(),
    _heartbeatTokenMemo: new Map(),
  };
  vm.createContext(sandbox);
  vm.runInContext(`${block}
    this._latestContextTruthBatchOffThread = _latestContextTruthBatchOffThread;
    this._refreshHeartbeatRuntimeTruthBatch = _refreshHeartbeatRuntimeTruthBatch;
    this._heartbeatTokenMemoKey = _heartbeatTokenMemoKey;
  `, sandbox);
  return sandbox;
}

test('_refreshHeartbeatRuntimeTruthBatch primes exactly the returned ids and skips the tick on pool failure', async () => {
  const sandbox = buildBatchSandbox();
  const sessA = { id: 'a', agentType: 'claude' };
  const sessB = { id: 'b', agentType: 'codex' };
  sandbox.sessions = new Map([['a', sessA], ['b', sessB]]);

  // Success path: pool returns a.
  sandbox._offthreadRead = async ({ onSuccess }) => onSuccess({ results: { a: { total: 1 }, b: null } });
  const now1 = Date.now();
  await sandbox._refreshHeartbeatRuntimeTruthBatch([sessA, sessB], now1);
  assert.deepEqual(sessA._lastRuntimeContextTruth, { total: 1, shaped: true });
  assert.equal(sessA._lastRuntimeContextTruthFetchedAt, now1);
  assert.equal(sessB._lastRuntimeContextTruth, null);
  assert.equal(sessB._lastRuntimeContextTruthFetchedAt, now1);

  // Failure path: must NOT touch session state (skip tick, serve stale — never main compute).
  sessA._lastRuntimeContextTruth = { stale: true };
  sessA._lastRuntimeContextTruthFetchedAt = 1;
  sandbox._offthreadRead = async ({ onFail }) => onFail();
  await sandbox._refreshHeartbeatRuntimeTruthBatch([sessA, sessB], Date.now());
  assert.deepEqual(sessA._lastRuntimeContextTruth, { stale: true }, 'pool failure must leave the previous value untouched');
  assert.equal(sessA._lastRuntimeContextTruthFetchedAt, 1, 'pool failure must not bump the fetched-at stamp');
});

test('an UNCHANGED heartbeat file signature is excluded from the batch — zero DB even off-thread', async () => {
  const sandbox = buildBatchSandbox();
  const changed = { id: 'changed', agentType: 'claude', jsonlPath: '/t/changed.jsonl' };
  const unchanged = { id: 'unchanged', agentType: 'claude', jsonlPath: '/t/unchanged.jsonl', model_id: 'm' };
  const memda = { id: 'w', agentType: 'memda' };
  sandbox.sessions = new Map([[changed.id, changed], [unchanged.id, unchanged], [memda.id, memda]]);
  // The heartbeat memo already holds `unchanged` under its CURRENT key. Build that key with the
  // REAL shared builder (the same one _heartbeatTokenSummaryMemoized writes with) — this is the
  // anti-drift contract: if the batch's exclusion check ever stops agreeing with the memo
  // writer's key, this exclusion breaks visibly.
  sandbox._heartbeatTokenFileInfo.set('/t/unchanged.jsonl', { exists: true, size: 100, mtimeMs: 5 });
  const unchangedKey = sandbox._heartbeatTokenMemoKey(unchanged, 'claude', unchanged.jsonlPath).key;
  assert.equal(unchangedKey, 'claude|/t/unchanged.jsonl|100|5|m', 'builder produces the documented key shape');
  sandbox._heartbeatTokenMemo.set('unchanged', { key: unchangedKey, summary: {} });
  const requested = [];
  sandbox._offthreadRead = async ({ payload, onSuccess }) => {
    requested.push(...payload.ids);
    return onSuccess({ results: {} });
  };
  await sandbox._refreshHeartbeatRuntimeTruthBatch([changed, unchanged, memda], Date.now());
  assert.deepEqual(requested.sort(), ['changed', 'w'],
    'memo-fresh sessions are skipped; changed + memda (always enters the summary path) are fetched');
});

test('source guard: BOTH the memoized summary and the batch exclusion use the ONE shared key builder (no inline copies)', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const memoizedStart = source.indexOf('function _heartbeatTokenSummaryMemoized(s, agentType, jsonlPath) {');
  const memoizedBody = source.slice(memoizedStart, source.indexOf('\nfunction _heartbeatProjection(', memoizedStart));
  assert.match(memoizedBody, /_heartbeatTokenMemoKey\(s, agentType, jsonlPath\)/, 'memoized summary uses the shared builder');
  const batchStart = source.indexOf('async function _refreshHeartbeatRuntimeTruthBatch(');
  const batchBody = source.slice(batchStart, source.indexOf('\nfunction _heartbeatTokenSummaryMemoized(', batchStart));
  assert.match(batchBody, /_heartbeatTokenMemoKey\(s, agentType, /, 'batch exclusion uses the shared builder');
  // The claude/codex key join must exist EXACTLY once — inside the builder. (The memda branch
  // keeps its own transcript-revision key by design.)
  const joins = source.match(/\[agentType, filePath, fileIdentity, s\.model_id \|\| ''\]\.join\('\|'\)/g) || [];
  assert.equal(joins.length, 1, 'no inline duplicate of the memo key construction remains');
});

function buildHeartbeatMemoSandbox() {
  const keyBlock = extractServerBlock(
    '// SINGLE builder for the claude/codex heartbeat token memo key.',
    'const _heartbeatTokenDiscoveryRetryAt',
  );
  const summaryBlock = extractServerBlock(
    'function _heartbeatTokenSummaryMemoized(s, agentType, jsonlPath) {',
    '\nfunction _heartbeatProjection(',
  );
  const sandbox = {
    Number,
    Math,
    Map,
    String,
    _heartbeatTokenFileInfo: new Map(),
    _heartbeatTokenMemo: new Map(),
    _heartbeatTokenPath: (s) => String(s._tokenJsonlPath || s.jsonlPath || ''),
    _tokenFileSignature: (p, { stat }) => `${p}|${Math.round(stat.size)}|${Math.round(stat.mtimeMs)}`,
    _sameTokenSummarySignature: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    _sessionTokenSummary: null,
    // The stale check is covered in token-compact-freeze.test.js; pass the summary through.
    _checkTokenTruthStale: (s, agentType, filePath, fileInfo, summary) => summary,
    indexModel: { _markTokenNoRecordReason: (s, reason) => { if (s) s._tokenNoRecordReason = reason; } },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${keyBlock}\n${summaryBlock}\nthis._heartbeatTokenSummaryMemoized = _heartbeatTokenSummaryMemoized;`, sandbox);
  return sandbox;
}

test('heartbeat token memo advances only after the exact observed file signature materializes', () => {
  const sandbox = buildHeartbeatMemoSandbox();
  const filePath = '/tmp/session.jsonl';
  const session = {
    id: 'session',
    agentType: 'codex',
    _tokenJsonlPath: filePath,
    model_id: 'gpt-test',
    _lastTokenSummary: { ctx: 212304 },
    _lastTokenSummaryFileSig: `${filePath}|100|1`,
  };
  sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 200, mtimeMs: 2 });
  sandbox._heartbeatTokenMemo.set(session.id, {
    key: `codex|${filePath}|100|1|gpt-test`,
    summary: session._lastTokenSummary,
  });
  let refreshes = 0;
  sandbox._sessionTokenSummary = () => {
    refreshes += 1;
    return session._lastTokenSummary;
  };

  const stale = sandbox._heartbeatTokenSummaryMemoized(session, 'codex', filePath);
  assert.equal(stale.ctx, 212304, 'stale-while-revalidate may serve the last good summary');
  assert.equal(refreshes, 1, 'the changed signature schedules a refresh');
  assert.equal(
    sandbox._heartbeatTokenMemo.get(session.id).key,
    `codex|${filePath}|100|1|gpt-test`,
    'the stale summary must not be certified under the new file signature',
  );

  sandbox._heartbeatTokenSummaryMemoized(session, 'codex', filePath);
  assert.equal(refreshes, 2, 'an unmaterialized signature remains retryable on the next heartbeat');

  session._lastTokenSummary = { ctx: 25894 };
  session._lastTokenSummaryFileSig = `${filePath}|200|2`;
  const compacted = sandbox._heartbeatTokenSummaryMemoized(session, 'codex', filePath);
  assert.equal(compacted.ctx, 25894);
  assert.equal(
    sandbox._heartbeatTokenMemo.get(session.id).key,
    `codex|${filePath}|200|2|gpt-test`,
    'the memo advances once the summary and observed file signature agree',
  );
  sandbox._heartbeatTokenSummaryMemoized(session, 'codex', filePath);
  assert.equal(refreshes, 2, 'materialized and memo-hit signatures do not enqueue redundant workers');
});

test('database token estimates clear transcript certification and invalidate the payload revision', () => {
  const block = extractServerBlock(
    'function _rememberTokenSummary(s, shaped, fileSig = \'\', opts = {}) {',
    '\n// never compute a cold/unseeded token-usage read',
  );
  const sandbox = {
    Number,
    Math,
    _markHeartbeatDirty: () => {},
    _sameTokenSummarySignature: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  };
  vm.createContext(sandbox);
  vm.runInContext(`${block}\nthis._rememberTokenSummary = _rememberTokenSummary;`, sandbox);
  const session = {
    _lastTokenSummary: { ctx: 25894 },
    _lastTokenSummaryFileSig: '/tmp/session.jsonl|200|2',
    _tokenSummaryRevision: 3,
  };

  sandbox._rememberTokenSummary(session, { ctx: 25894 }, '', { clearFileSig: true });

  assert.equal(session._lastTokenSummaryFileSig, '', 'an estimate cannot certify a transcript signature');
  assert.equal(session._tokenSummaryRevision, 4, 'clearing provenance invalidates the whole payload memo');

  const unfiled = { _lastTokenSummary: { ctx: 10 }, _tokenSummaryRevision: 1 };
  sandbox._rememberTokenSummary(unfiled, { ctx: 10 });
  assert.equal(unfiled._tokenSummaryRevision, 1, 'absent and empty file provenance are equivalent');
});

test('file-backed database fallbacks explicitly clear transcript certification', () => {
  const block = extractServerBlock(
    'function _sessionTokenSummary(s, agentType, jsonlPath, opts = {}) {',
    '\n// Mirror of formatTokens for the stored-estimate fallback',
  );
  const matches = block.match(/_rememberTokenSummary\(s, (?:seeded|shaped), '', \{ clearFileSig: fileBacked \}\)/g) || [];
  assert.equal(matches.length, 2, 'both lightweight and full file-backed DB fallbacks clear file provenance');
});

function buildHeartbeatDiscoverySandbox() {
  const block = extractServerBlock(
    'function _heartbeatTokenPath(s, agentType) {',
    'async function _refreshHeartbeatTokenFileInfo(snapshot) {',
  );
  const sandbox = {
    process: { env: {} },
    // token-truth-stale plumbing referenced by the sliced server regions (no-ops here).
    runtimeContextTruth: require('../lib/runtime-context-truth'),
    recordSessionDiagnostic: () => {},
    _markTokenNoRecordReason: (s, reason) => { if (s) s._tokenNoRecordReason = reason; },
    indexModel: { _markTokenNoRecordReason: (s, reason) => { if (s) s._tokenNoRecordReason = reason; } },
    heartbeatToken: { _decorateTokenStale: (s, summary) => summary },
    _tokenStaleFlags: require('../lib/env-flags').createEnvFlags({ env: {}, warn: () => {} }),
    Date,
    Number,
    Math,
    Map,
    Set,
    String,
    serverConfig: { HOME: '/tmp' },
    createReadPoolBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
    _getReadPoolClient: () => ({}),
    _heartbeatAgentType: (s) => s.agentType || 'codex',
    _heartbeatTokenFileInfo: new Map(),
    _heartbeatTokenMemo: new Map(),
    _offthreadRead: null,
    dbModule: { getDbPath: () => '/tmp/test.db' },
    MEMDA_SESSIONS_DIR: '/tmp/memda-sessions',
    memdaTranscript: { MEMDA_PROJECT_ENTRY: '-tmp-project' },
    sessions: new Map(),
  };
  sandbox.getSession = (id) => sandbox.sessions.get(id);
  vm.createContext(sandbox);
  vm.runInContext(`${block}
    this._heartbeatTokenPath = _heartbeatTokenPath;
    this._discoverHeartbeatCodexTokenPaths = _discoverHeartbeatCodexTokenPaths;
  `, sandbox);
  return sandbox;
}

test('a known-missing Codex token path is rediscovered and replaces the stale token path', async () => {
  const sandbox = buildHeartbeatDiscoverySandbox();
  const session = {
    id: 'session',
    agentType: 'codex',
    jsonlPath: '/tmp/missing.jsonl',
    _tokenJsonlPath: '/tmp/missing.jsonl',
    _claudeSessionId: 'thread-id',
    cwd: '/tmp/project',
  };
  sandbox.sessions.set(session.id, session);
  sandbox._heartbeatTokenFileInfo.set('/tmp/missing.jsonl', { exists: false, size: 0, mtimeMs: 0 });
  const requests = [];
  sandbox._offthreadRead = async ({ payload, onSuccess }) => {
    requests.push(payload.sessions);
    return onSuccess({ results: [{ id: session.id, path: '/tmp/current.jsonl' }] });
  };

  await sandbox._discoverHeartbeatCodexTokenPaths([session]);

  assert.equal(requests.length, 1, 'a known-missing non-empty path must not suppress rediscovery');
  assert.equal(session._tokenJsonlPath, '/tmp/current.jsonl', 'the verified resolver result becomes token authority');
  assert.equal(sandbox._heartbeatTokenPath(session, 'codex'), '/tmp/current.jsonl');
});

test('heartbeat discovery preserves prepared file/history metadata for the same identity and path', async () => {
  const sandbox = buildHeartbeatDiscoverySandbox();
  const cache = { threadId: 'thread', providerResumeId: 'alias', path: '/rollout', fileSize: 42, mtimeMs: 10, modifiedAt: 'time', historyMode: 'paginated', metadataPresent: true };
  const session = { id: 's', agentType: 'codex', _providerId: 'codex', _claudeSessionId: 'thread', _providerResumeId: 'alias',
    _launchPlanGeneration: 1, cmd: 'codex', cwd: '/work', _tokenJsonlPath: '/rollout', _codexRolloutPathCache: cache };
  sandbox.sessions.set('s', session);
  sandbox._heartbeatTokenFileInfo.set('/rollout', { exists: false });
  sandbox._offthreadRead = async ({ onSuccess }) => onSuccess({ results: [{ id: 's', path: '/rollout' }] });
  await sandbox._discoverHeartbeatCodexTokenPaths([session]);
  for (const field of ['fileSize', 'mtimeMs', 'modifiedAt', 'historyMode', 'metadataPresent', 'providerResumeId']) {
    assert.equal(session._codexRolloutPathCache[field], cache[field], field);
  }
});

test('held heartbeat discovery rejects changed object/provider/identity/generation/cwd and leaves replacement retry ownership untouched', async () => {
  for (const mutate of [
    (sandbox, session) => sandbox.sessions.set('s', { ...session, _tokenJsonlPath: '' }),
    (sandbox, session) => { session._providerId = 'claude'; },
    (sandbox, session) => { session._claudeSessionId = 'new'; },
    (sandbox, session) => { session._providerResumeId = 'new-alias'; },
    (sandbox, session) => { session._launchPlanGeneration += 1; },
    (sandbox, session) => { session.cwd = '/other'; },
  ]) {
    const sandbox = buildHeartbeatDiscoverySandbox();
    const session = { id: 's', agentType: 'codex', _providerId: 'codex', _claudeSessionId: 'thread', _providerResumeId: '', _launchPlanGeneration: 1, cmd: 'codex', cwd: '/work' };
    sandbox.sessions.set('s', session);
    let release, entered;
    const requested = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    sandbox._offthreadRead = async ({ onSuccess }) => { entered(); await gate; return onSuccess({ results: [{ id: 's', path: '/old-result' }] }); };
    const pending = sandbox._discoverHeartbeatCodexTokenPaths([session]);
    await requested;
    mutate(sandbox, session);
    const retry = vm.runInContext('_heartbeatTokenDiscoveryRetryAt.get("s")', sandbox);
    release();
    await pending;
    assert.notEqual(sandbox.sessions.get('s')._tokenJsonlPath, '/old-result');
    assert.equal(vm.runInContext('_heartbeatTokenDiscoveryRetryAt.get("s")', sandbox), retry);
  }
});
